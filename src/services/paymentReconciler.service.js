const Payment = require('../models/Payment.model');
const VendorPayment = require('../models/VendorPayment.model');
const Auction = require('../models/Auction.model');
const razorpay = require('./providers/razorpayProvider');
const paymentService = require('./payment.service');
const vendorPaymentService = require('./vendorPayment.service');
const { PAYMENT_STATUS } = require('../constants/walletEnums');
const { AUCTION_STATUS } = require('../constants/auctionEnums');
const ApiError = require('../utils/apiError');
const httpStatus = require('../constants/httpStatus');
const MESSAGES = require('../constants/messages');

/* eslint-disable no-console */

/**
 * Asking Razorpay whether an order was paid, instead of waiting to be told.
 *
 * The checkout callback is lost whenever the buyer closes the app after paying,
 * and a webhook only helps where one is configured and reachable. Every path
 * here ends in the same creditForPayment those use, which fulfils exactly once,
 * so it does not matter which of them gets there first.
 */

const INTERVAL_MS = 60 * 1000;
const BATCH_LIMIT = 50;
// New orders are checked on every pass; after that, abandoned checkouts only
// occasionally, and not at all once they are too old to still be paid.
const FRESH_MS = 30 * 60 * 1000;
const RECHECK_MS = 15 * 60 * 1000;
const LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;

const UNPAID = [PAYMENT_STATUS.CREATED, PAYMENT_STATUS.FAILED];
// Real gateway orders only — manual NEFT rows carry their own references.
const GATEWAY_ORDER = /^order_/;

/** Checks one unpaid row and fulfils it if Razorpay holds the money. Throws if
 *  Razorpay cannot be reached. Returns the up-to-date row. */
const reconcile = async (payment, Model = Payment, service = paymentService) => {
  const attempts = await razorpay.fetchOrderPayments(payment.razorpayOrderId);
  await Model.updateOne({ _id: payment._id }, { $set: { gatewayCheckedAt: new Date() } });

  const captured = attempts.find((p) => p.status === 'captured' && !p.amount_refunded);
  if (captured) {
    console.warn('[Payment] recovered from Razorpay', payment.razorpayOrderId, captured.id);
    return service.creditForPayment(payment, {
      paymentId: captured.id,
      signature: null,
      capturedAt: new Date(captured.created_at * 1000),
    });
  }

  if (attempts.some((p) => p.status === 'authorized')) {
    console.warn(
      '[Payment] authorized but not captured — check auto-capture in Razorpay',
      payment.razorpayOrderId
    );
  }
  return Model.findById(payment._id);
};

/**
 * Called before a device is taken away from a buyer whose time ran out.
 * Returns true when it is safe to do so: nothing was paid. False means it has
 * just been settled, or Razorpay could not answer and the caller should leave
 * the device alone until the next pass.
 */
const confirmUnpaid = async (auction) => {
  if (!auction.winnerId || !razorpay.isConfigured()) return true;

  const open = await Payment.find({
    userId: auction.winnerId,
    $or: [{ auctionId: auction._id }, { auctionIds: auction._id }],
    status: { $in: UNPAID },
    razorpayOrderId: GATEWAY_ORDER,
  }).sort({ createdAt: -1 });

  for (const payment of open) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await reconcile(payment);
    } catch (err) {
      const status = err.response?.status;
      // A definite refusal (unknown order, bad key) will not fix itself, and
      // must not block the auction forever. Anything else is worth waiting for.
      if (status >= 400 && status < 500 && status !== 429) continue; // eslint-disable-line no-continue
      console.error('[Payment] could not confirm with Razorpay', payment.razorpayOrderId, err.message);
      return false;
    }
  }

  return !(await Auction.exists({ _id: auction._id, status: AUCTION_STATUS.SOLD }));
};

/** What the app asks when its payment screen closes, however it closed. */
const getStatus = async (userId, orderId) => {
  let payment = await Payment.findOne({ razorpayOrderId: orderId, userId });
  if (!payment) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.PAYMENT.ORDER_NOT_FOUND);

  if (UNPAID.includes(payment.status) && razorpay.isConfigured()) {
    try {
      payment = await reconcile(payment);
    } catch (err) {
      // Not an error for the app: the background pass will settle it.
      console.error('[Payment] status check failed', orderId, err.message);
    }
  }

  const paid = payment.status === PAYMENT_STATUS.PAID;
  const result = paid ? await paymentService.describePaid(userId, payment) : { payment };
  return { orderId, status: payment.status, paid, ...result };
};

/**
 * The vendor-side twin of getStatus: what the admin/vendor panel asks when
 * its licence-purchase Checkout closes, however it closed. Same reconcile
 * path as the background pass, just run on demand instead of waiting up to
 * a minute for the next sweep.
 */
const getVendorStatus = async (vendorId, orderId) => {
  let payment = await VendorPayment.findOne({ razorpayOrderId: orderId, vendorId });
  if (!payment) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.PAYMENT.ORDER_NOT_FOUND);

  if (UNPAID.includes(payment.status) && razorpay.isConfigured()) {
    try {
      payment = await reconcile(payment, VendorPayment, vendorPaymentService);
    } catch (err) {
      // Not an error for the caller: the background pass will settle it.
      console.error('[VendorPayment] status check failed', orderId, err.message);
    }
  }

  return {
    orderId,
    status: payment.status,
    paid: payment.status === PAYMENT_STATUS.PAID,
    licences: payment.licences,
  };
};

const checkUnpaid = async (Model, service, now) => {
  const ago = (ms) => new Date(now - ms);
  const due = await Model.find({
    status: { $in: UNPAID },
    razorpayOrderId: GATEWAY_ORDER,
    createdAt: { $gte: ago(LOOKBACK_MS) },
    $or: [
      { createdAt: { $gte: ago(FRESH_MS) } },
      { gatewayCheckedAt: null },
      { gatewayCheckedAt: { $lte: ago(RECHECK_MS) } },
    ],
  })
    .sort({ gatewayCheckedAt: 1 })
    .limit(BATCH_LIMIT);

  let recovered = 0;
  for (const payment of due) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const after = await reconcile(payment, Model, service);
      if (after?.status === PAYMENT_STATUS.PAID) recovered += 1;
    } catch (err) {
      console.error('[Payment] reconcile failed', payment.razorpayOrderId, err.message);
    }
  }
  return recovered;
};

/** Paid, but we stopped before handing over what was bought. */
const finishInterrupted = async (Model, service, now) => {
  const stuck = await Model.find({
    status: PAYMENT_STATUS.PAID,
    fulfilledAt: null,
    razorpayOrderId: GATEWAY_ORDER,
    razorpayPaymentId: { $ne: null },
    createdAt: { $gte: new Date(now - LOOKBACK_MS) },
    // Leave alone anything another request may be fulfilling right now.
    updatedAt: { $lte: new Date(now - INTERVAL_MS) },
  }).limit(BATCH_LIMIT);

  for (const payment of stuck) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await service.creditForPayment(payment, { paymentId: payment.razorpayPaymentId });
    } catch (err) {
      console.error('[Payment] could not finish', payment.razorpayOrderId, err.message);
    }
  }
};

/** One full pass. Safe to run alongside itself and live traffic. */
const run = async () => {
  if (!razorpay.isConfigured()) return 0;
  const now = Date.now();
  let recovered = 0;
  for (const [Model, service] of [
    [Payment, paymentService],
    [VendorPayment, vendorPaymentService],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    recovered += await checkUnpaid(Model, service, now);
    // eslint-disable-next-line no-await-in-loop
    await finishInterrupted(Model, service, now);
  }
  return recovered;
};

let timer = null;
let running = false;

const start = () => {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return; // a slow Razorpay must not stack up passes
    running = true;
    try {
      await run();
    } catch (err) {
      console.error('[Payment] reconcile pass failed', err.message);
    } finally {
      running = false;
    }
  }, INTERVAL_MS);
  if (timer.unref) timer.unref();
};

module.exports = { confirmUnpaid, getStatus, getVendorStatus, run, start };
