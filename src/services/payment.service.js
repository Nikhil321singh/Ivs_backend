const Payment = require('../models/Payment.model');
const Auction = require('../models/Auction.model');
const Order = require('../models/Order.model');
const vendorPaymentService = require('./vendorPayment.service');
const auctionCloser = require('./auctionCloser.service');
const razorpay = require('./providers/razorpayProvider');
const appleProvider = require('./providers/appleProvider');
const walletService = require('./wallet.service');
const entitlementService = require('./entitlement.service');
const auctionSale = require('./auctionSale.service');
const referralService = require('./referral.service');
const PRICING = require('../constants/pricing');
const settingsService = require('./settings.service');
const { SETTING_KEYS } = require('../constants/settings');
const { BILLING_MODE } = require('../constants/entitlementEnums');
const {
  PAYMENT_STATUS,
  PAYMENT_PROVIDER,
  TXN_REASON,
  TXN_REF_TYPE,
} = require('../constants/walletEnums');
const { NotificationTypeV2 } = require('@apple/app-store-server-library');
const { APPLE_PRODUCT_TOKENS } = require('../constants/applePricing');
const { ORDER_SOURCE } = require('../constants/auctionEnums');
const {
  PAYMENT_PURPOSE,
  ENTITLEMENT_REASON,
  ENTITLEMENT_REF_TYPE,
} = require('../constants/entitlementEnums');
const ApiError = require('../utils/apiError');
const httpStatus = require('../constants/httpStatus');
const MESSAGES = require('../constants/messages');

/* eslint-disable no-console */

/**
 * Creates a Razorpay order for a token top-up and records it as CREATED.
 * Returns everything the client needs to open Checkout. Tokens are NOT
 * credited here — only after Razorpay confirms payment (webhook or /verify).
 */
const createTopupOrder = async (userId, amountInr) => {
  if (!razorpay.isConfigured()) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYMENT.NOT_CONFIGURED);
  }

  // In SUBSCRIPTION mode nothing spends tokens, so selling them would take
  // money for something the customer cannot use. WALLET and BOTH still sell —
  // BOTH is the cutover mode, where tokens remain spendable as a fallback.
  if ((await settingsService.get(SETTING_KEYS.BILLING_MODE)) === BILLING_MODE.SUBSCRIPTION) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.TOPUP_DISABLED);
  }
  if (amountInr < PRICING.MIN_TOPUP_INR) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.MIN_AMOUNT);
  }
  if (amountInr > PRICING.MAX_TOPUP_INR) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.MAX_AMOUNT);
  }

  const amountPaise = Math.round(amountInr * 100);
  const tokens = amountInr * PRICING.TOKEN_PER_INR;

  // Razorpay caps `receipt` at 40 chars. A full ObjectId (24) + prefix +
  // timestamp overflows that, so use the last 8 chars of the userId plus a
  // base36 timestamp — unique per user per ms and comfortably under 40. The
  // full userId is still recorded in `notes` and on our Payment row.
  const receipt = `topup_${String(userId).slice(-8)}_${Date.now().toString(36)}`;

  let order;
  try {
    order = await razorpay.createOrder({
      amountPaise,
      currency: 'INR',
      receipt,
      notes: { userId: String(userId), tokens: String(tokens) },
    });
  } catch (err) {
    console.error('[Payment] Razorpay order creation failed', err.response?.data || err.message);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYMENT.ORDER_CREATE_FAILED);
  }

  await Payment.create({
    userId,
    razorpayOrderId: order.id,
    amountPaise,
    currency: 'INR',
    tokens,
    notes: order.notes || null,
  });

  return {
    orderId: order.id,
    amount: amountPaise,
    currency: 'INR',
    tokens,
    razorpayKeyId: razorpay.getKeyId(),
    checkout: razorpay.getCheckoutOptions(),
  };
};

/** Hands over what a PAID payment bought. Safe to repeat. */
const fulfil = async (claimed, { capturedAt }) => {
  const paymentId = claimed.razorpayPaymentId;

  if (claimed.purpose === PAYMENT_PURPOSE.AUCTION) {
    // A sale between two users. Nothing is credited to anyone's balance — the
    // auction(s) simply become SOLD, and everyone involved is told. A cart
    // checkout carries `auctionIds` (several devices, one payment); a
    // single-device win still carries `auctionId`.
    if (claimed.auctionIds?.length) {
      await auctionSale.completeCartSale(claimed);
    } else {
      await auctionSale.completeSale(claimed, { capturedAt });
    }
    claimed.fulfilledAt = new Date();
    await claimed.save();
    return claimed;
  }

  if (claimed.purpose === PAYMENT_PURPOSE.PLAN) {
    // Credit what was sold, not what the plan says today — an admin may have
    // repriced or re-quota'd it between checkout and capture.
    const quotas = claimed.planSnapshot?.quotas
      ? Object.fromEntries(claimed.planSnapshot.quotas)
      : {};

    await entitlementService.creditPack(claimed.userId, quotas, {
      reason: ENTITLEMENT_REASON.PLAN_PURCHASE,
      referenceType: ENTITLEMENT_REF_TYPE.PAYMENT,
      referenceId: claimed._id,
      // creditPack suffixes this per feature, so a two-feature pack replayed by
      // a duplicate webhook still grants each feature exactly once.
      idempotencyKey: `payment-${paymentId}`,
      metadata: { orderId: claimed.razorpayOrderId, planCode: claimed.planSnapshot?.code },
    });

    // `creditTxnId` intentionally stays null: it references a WalletTransaction
    // and a pack writes one EntitlementTransaction per feature, so there is no
    // single row to point at. Those rows carry referenceId → this Payment,
    // which is the durable link in the direction that actually gets queried.
  } else {
    const txn = await walletService.credit(claimed.userId, claimed.tokens, {
      reason: TXN_REASON.TOPUP,
      referenceType: TXN_REF_TYPE.PAYMENT,
      referenceId: claimed._id,
      idempotencyKey: `payment-${paymentId}`,
      metadata: { orderId: claimed.razorpayOrderId },
    });

    claimed.creditTxnId = txn._id;
  }

  claimed.fulfilledAt = new Date();
  await claimed.save();

  // A successful purchase — pack or top-up — unlocks any pending referral
  // reward. Non-fatal: never fail the fulfilment because a payout had trouble.
  // This is also why the referral programme survives the move to credit packs:
  // with top-ups switched off, a pack purchase is the qualifying event.
  try {
    await referralService.maybeRewardReferral(claimed.userId);
  } catch (err) {
    console.error('[Payment] referral reward failed for', String(claimed._id), err.message);
  }

  return claimed;
};

/**
 * Fulfils a confirmed payment exactly once. Both the webhook and the client
 * /verify path funnel through here; the CREATED→PAID flip is atomic, so
 * whichever arrives first does the work and the other is a no-op.
 *
 * What "fulfil" means depends on what was bought: a PLAN grants credits from
 * the snapshot frozen at order time, a TOPUP credits tokens to the wallet, and
 * an AUCTION completes a sale between two users.
 *
 * The referral payout that follows applies to PLAN and TOPUP only. An auction
 * payment is a buyer paying a seller, not a purchase from us, so it must not
 * trigger a reward — and it must not credit anything to the payer's wallet.
 */
const creditForPayment = async (payment, { paymentId, signature, capturedAt = new Date() }) => {
  const claimed = await Payment.findOneAndUpdate(
    // FAILED counts as unpaid: Razorpay lets the buyer try again on the same
    // order, so a failed UPI attempt is often followed by a successful one.
    { _id: payment._id, status: { $in: [PAYMENT_STATUS.CREATED, PAYMENT_STATUS.FAILED] } },
    {
      status: PAYMENT_STATUS.PAID,
      razorpayPaymentId: paymentId,
      razorpaySignature: signature || null,
    },
    { new: true }
  );

  if (claimed) return fulfil(claimed, { capturedAt });

  // Already PAID. If fulfilment was interrupted (DB timeout, restart), finish
  // it: every step in it is idempotent, so a redundant call is a safe no-op.
  const existing = await Payment.findById(payment._id);
  if (existing?.status === PAYMENT_STATUS.PAID && !existing.fulfilledAt) {
    try {
      return await fulfil(existing, { capturedAt });
    } catch (err) {
      console.error('[Payment] fulfilment retry failed for', String(existing._id), err.message);
    }
  }
  return existing;
};

/**
 * Redirect-mode callback. With `redirect: true` Razorpay does not call the
 * client-side handler — it form-POSTs the result straight to `callback_url`,
 * unauthenticated and from the user's WebView. So there is no req.user here:
 * the order id is the only identifier, and the signature is what proves the
 * payload came from Razorpay. Never throws — the caller has to answer a
 * browser navigation, so every outcome resolves to a status the app can act
 * on. The webhook remains the source of truth if this path is interrupted.
 */
const handleCheckoutCallback = async ({ orderId, paymentId, signature }) => {
  if (!orderId || !paymentId || !signature) {
    // Razorpay posts error[...] fields instead of the success triplet when the
    // payment fails or the user abandons it.
    return { status: 'failed', orderId: orderId || null, paymentId: paymentId || null };
  }

  if (!razorpay.verifyCheckoutSignature({ orderId, paymentId, signature })) {
    console.error('[Payment] callback signature mismatch for order', orderId);
    return { status: 'failed', orderId, paymentId };
  }

  const payment = await Payment.findOne({ razorpayOrderId: orderId });
  if (!payment) {
    console.error('[Payment] callback for unknown order', orderId);
    return { status: 'failed', orderId, paymentId };
  }

  await creditForPayment(payment, { paymentId, signature, capturedAt: new Date() });

  return { status: 'success', orderId, paymentId };
};

/** What a paid order gave the buyer, in the shape the app shows. */
const describePaid = async (userId, updated) => {
  if (updated.purpose === PAYMENT_PURPOSE.PLAN) {
    const { credits } = await entitlementService.getSummary(userId);
    return { payment: updated, credits };
  }

  if (updated.purpose === PAYMENT_PURPOSE.AUCTION) {
    const order = await Order.findOne(
      updated.orderId ? { _id: updated.orderId } : { paymentId: updated._id }
    )
      .select('orderNumber fulfilmentStatus paidAt')
      .lean();
    const orderInfo = order
      ? { order: { id: String(order._id), orderNumber: order.orderNumber, paid: !!order.paidAt } }
      : {};

    // Nothing was credited to a balance — the useful answer is the sale(s)
    // themselves. A cart checkout paid for several devices at once; a
    // single-device win still returns the one `auction` shape clients expect.
    if (updated.auctionIds?.length) {
      const auctions = await Auction.find({ _id: { $in: updated.auctionIds } }).lean();
      return {
        payment: updated,
        ...orderInfo,
        auctions: auctions.map((a) => ({ id: String(a._id), status: a.status })),
      };
    }

    const auction = await Auction.findById(updated.auctionId).lean();
    return {
      payment: updated,
      ...orderInfo,
      auction: auction ? { id: String(auction._id), status: auction.status } : null,
    };
  }

  return { payment: updated, balance: await walletService.getBalance(userId) };
};

/**
 * Client-side fast-path: verify the checkout signature and credit immediately
 * so the app can show the new balance without waiting for the webhook.
 */
const verifyPayment = async (userId, { orderId, paymentId, signature }) => {
  if (!razorpay.verifyCheckoutSignature({ orderId, paymentId, signature })) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.SIGNATURE_INVALID);
  }

  const payment = await Payment.findOne({ razorpayOrderId: orderId, userId });
  if (!payment) {
    throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.PAYMENT.ORDER_NOT_FOUND);
  }

  const updated = await creditForPayment(payment, { paymentId, signature, capturedAt: new Date() });

  return describePaid(userId, updated);
};

/**
 * Server-to-server webhook (source of truth). Signature is verified over the
 * RAW body. Always resolves for handled/ignored events so Razorpay doesn't
 * retry indefinitely; a bad signature throws (→ 400) so forged calls fail.
 */
const handleWebhook = async (rawBody, signature) => {
  if (!razorpay.verifyWebhookSignature(rawBody, signature)) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.SIGNATURE_INVALID);
  }

  const event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody));
  const entity = event.payload?.payment?.entity;

  if (event.event === 'payment.captured' && entity?.order_id) {
    const payment = await Payment.findOne({ razorpayOrderId: entity.order_id });
    if (payment) {
      const capturedAtSeconds = entity.captured_at || entity.created_at;
      const capturedAt = capturedAtSeconds ? new Date(capturedAtSeconds * 1000) : new Date();
      await creditForPayment(payment, { paymentId: entity.id, signature: null, capturedAt });
    } else {
      await vendorPaymentService.handleWebhookEvent(entity, event.event);
    }
  } else if (event.event === 'payment.failed' && entity?.order_id) {
    const payment = await Payment.findOne({ razorpayOrderId: entity.order_id });
    if (payment) {
      const failed = await Payment.findOneAndUpdate(
        { razorpayOrderId: entity.order_id, status: PAYMENT_STATUS.CREATED },
        { status: PAYMENT_STATUS.FAILED, razorpayPaymentId: entity.id },
        { new: true }
      );
      if (failed?.notes?.source === ORDER_SOURCE.BUY_NOW && failed.notes.reserved === true) {
        const released = await auctionSale.releaseBuyNowReservation({
          auctionId: failed.auctionId,
          buyerId: failed.userId,
          paymentId: failed._id,
        });
        if (released) await auctionCloser.closeAuction(released._id);
      }
    } else {
      await vendorPaymentService.handleWebhookEvent(entity, event.event);
    }
  }

  return { event: event.event };
};

/* ------------------------------------------------------------------------- *
 * Apple In-App Purchase (StoreKit 2) wallet top-ups — iOS only.
 *
 * Unlike Razorpay, there is no "create order" step: the app has already been
 * charged by Apple by the time it calls us, so we always credit (no
 * BILLING_MODE gate) and the only job here is to verify the signed transaction
 * and credit the mapped tokens EXACTLY ONCE. The app marks the StoreKit
 * purchase finished only after we succeed and retries on every launch until
 * then, so these handlers must be strictly idempotent.
 * ------------------------------------------------------------------------- */

/**
 * Flips an Apple top-up Payment CREATED → PAID and credits its tokens exactly
 * once, mirroring creditForPayment's TOPUP branch. The atomic status flip plus
 * the wallet idempotencyKey mean a replay (or a concurrent duplicate request)
 * credits nothing a second time.
 */
const creditForAppleTopup = async (payment) => {
  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, status: PAYMENT_STATUS.CREATED },
    { status: PAYMENT_STATUS.PAID },
    { new: true }
  );

  // Already PAID by a previous (or racing) request — nothing more to do.
  if (!claimed) return Payment.findById(payment._id);

  const txn = await walletService.credit(claimed.userId, claimed.tokens, {
    reason: TXN_REASON.TOPUP,
    referenceType: TXN_REF_TYPE.PAYMENT,
    referenceId: claimed._id,
    idempotencyKey: `apple-${claimed.appleTransactionId}`,
    metadata: {
      appleTransactionId: claimed.appleTransactionId,
      appleProductId: claimed.appleProductId,
      appleEnvironment: claimed.appleEnvironment,
    },
  });

  claimed.creditTxnId = txn._id;
  await claimed.save();

  // First successful top-up unlocks any pending referral reward — same as a
  // Razorpay top-up. Non-fatal: a payout hiccup must never fail the credit.
  try {
    await referralService.maybeRewardReferral(claimed.userId);
  } catch (err) {
    console.error('[Payment] apple referral reward failed for', String(claimed._id), err.message);
  }

  return claimed;
};

/**
 * Verifies a StoreKit 2 signed transaction and credits the mapped tokens.
 *
 * Idempotency contract the iOS app relies on:
 *  - a replay by the SAME user → success with the current balance, credited once
 *  - the same transaction by a DIFFERENT user → 409 (never credited to them)
 *  - a forged/invalid JWS, unknown product, or revoked transaction → 400
 * The app treats 200 and 409 as "done" and anything else as "retry later", so
 * only genuine server faults may surface as 5xx.
 */
const verifyAppleTopup = async (userId, signedTransaction) => {
  if (!appleProvider.isConfigured()) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYMENT.NOT_CONFIGURED);
  }

  // An unverifiable JWS is a client/forgery problem, not a server fault → 400.
  let verified;
  try {
    verified = await appleProvider.verifyTransaction(signedTransaction);
  } catch (err) {
    console.error('[Payment] apple transaction verification failed', err.message);
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.SIGNATURE_INVALID);
  }

  const { payload, environment } = verified;

  // A revoked transaction (refunded/charged-back before it ever reached us)
  // must not be credited.
  if (payload.revocationDate) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.APPLE_REVOKED);
  }

  // The server owns the product → token mapping; the client's token count is
  // never trusted. An id we don't sell is a 400.
  const tokens = APPLE_PRODUCT_TOKENS[payload.productId];
  if (!tokens) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.APPLE_UNKNOWN_PRODUCT);
  }

  const transactionId = String(payload.transactionId);
  // Apple's `price` is in milli-units of the storefront currency; amountPaise
  // is price / 10. Older transactions may omit price entirely → record 0.
  const amountPaise = payload.price != null ? Math.round(payload.price / 10) : 0;

  let payment = await Payment.findOne({ appleTransactionId: transactionId });
  if (!payment) {
    try {
      payment = await Payment.create({
        userId,
        provider: PAYMENT_PROVIDER.APPLE,
        appleTransactionId: transactionId,
        appleOriginalTransactionId: payload.originalTransactionId
          ? String(payload.originalTransactionId)
          : null,
        appleProductId: payload.productId,
        appleEnvironment: environment,
        amountPaise,
        currency: payload.currency || 'INR',
        tokens,
        notes: { appleTransactionId: transactionId },
      });
    } catch (err) {
      // Lost a create race with a concurrent identical request — re-read the
      // row the winner inserted and carry on with the shared idempotent path.
      if (err.code === 11000) {
        payment = await Payment.findOne({ appleTransactionId: transactionId });
      } else {
        throw err;
      }
    }
  }

  // The transaction belongs to someone else's account. StoreKit transaction ids
  // are globally unique, so this is a replay against a different user → 409.
  if (String(payment.userId) !== String(userId)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.PAYMENT.APPLE_ALREADY_USED);
  }

  const credited = await creditForAppleTopup(payment);

  return {
    balance: await walletService.getBalance(userId),
    tokens: credited.tokens,
    transactionId,
  };
};

/**
 * App Store Server Notifications V2 (source of truth for refunds). The JWS
 * authenticates itself, so there is no raw-body parser and no shared secret —
 * verification is the signature check. Returns quickly for everything that is
 * not a REFUND; Apple retries anything that is not answered 200, so only an
 * invalid signature is allowed to surface as an error (→ 400).
 *
 * On REFUND we atomically flip the matching Payment PAID → REFUNDED and claw
 * back min(current balance, tokens) with APPLE_REFUND. The flip makes replays a
 * no-op (a second notification finds no PAID row), and clamping to the balance
 * means a user who already spent the tokens never goes negative — any shortfall
 * is logged, not forced onto the ledger.
 */
const handleAppleWebhook = async (signedPayload) => {
  let verified;
  try {
    verified = await appleProvider.verifyNotification(signedPayload);
  } catch (err) {
    console.error('[Payment] apple notification verification failed', err.message);
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYMENT.SIGNATURE_INVALID);
  }

  const { payload, environment } = verified;

  // Everything except a refund is ignored — acknowledged so Apple stops retrying.
  if (payload.notificationType !== NotificationTypeV2.REFUND) {
    return { notificationType: payload.notificationType, handled: false };
  }

  const signedTransactionInfo = payload.data?.signedTransactionInfo;
  if (!signedTransactionInfo) {
    console.error('[Payment] apple REFUND notification had no signedTransactionInfo');
    return { notificationType: payload.notificationType, handled: false };
  }

  // The embedded transaction is already authenticated by the notification's own
  // chain; decode it in the environment the notification matched. A decode
  // failure here is logged and acknowledged (200) rather than thrown — only the
  // notification signature governs the status code.
  let txPayload;
  try {
    txPayload = await appleProvider.decodeTransaction(signedTransactionInfo, environment);
  } catch (err) {
    console.error('[Payment] apple REFUND transaction decode failed', err.message);
    return { notificationType: payload.notificationType, handled: false };
  }

  const transactionId = String(txPayload.transactionId);

  // Atomic PAID → REFUNDED: whichever notification arrives first does the work,
  // replays find nothing to flip and become no-ops.
  const payment = await Payment.findOneAndUpdate(
    { appleTransactionId: transactionId, status: PAYMENT_STATUS.PAID },
    { status: PAYMENT_STATUS.REFUNDED },
    { new: true }
  );

  if (!payment) {
    // Unknown transaction, or already refunded — either way, nothing to debit.
    return { notificationType: payload.notificationType, handled: false };
  }

  const balance = await walletService.getBalance(payment.userId);
  const toDebit = Math.min(balance, payment.tokens);

  if (toDebit > 0) {
    try {
      await walletService.debit(payment.userId, toDebit, {
        reason: TXN_REASON.APPLE_REFUND,
        referenceType: TXN_REF_TYPE.PAYMENT,
        referenceId: payment._id,
        idempotencyKey: `apple-refund-${transactionId}`,
        metadata: { appleTransactionId: transactionId, refundedTokens: payment.tokens },
      });
    } catch (err) {
      // A racing spend can make the balance drop below toDebit between the read
      // and the conditional decrement. Log and acknowledge — never 5xx a webhook.
      console.error('[Payment] apple refund debit failed for', String(payment._id), err.message);
    }
  }

  if (toDebit < payment.tokens) {
    // The user had already spent some/all of the refunded tokens; we never pull
    // the balance negative, so the gap is a write-off we surface for reconciliation.
    console.error(
      `[Payment] apple refund shortfall on ${String(payment._id)}: refunded ${payment.tokens} tokens, ` +
        `only ${toDebit} were available to claw back (${payment.tokens - toDebit} already spent)`
    );
  }

  return { notificationType: payload.notificationType, handled: true, debited: toDebit };
};

module.exports = {
  creditForPayment,
  describePaid,
  createTopupOrder,
  handleCheckoutCallback,
  verifyPayment,
  handleWebhook,
  verifyAppleTopup,
  handleAppleWebhook,
};
