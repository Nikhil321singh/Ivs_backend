const mongoose = require('mongoose');
const { PAYMENT_STATUS, PAYMENT_PROVIDER } = require('../constants/walletEnums');
const { PAYMENT_PURPOSE } = require('../constants/entitlementEnums');

const { Schema } = mongoose;

/**
 * A top-up / purchase order. Created (status CREATED) when the client asks to
 * buy tokens; flipped to PAID once the provider confirms the charge, at which
 * point `tokens` are credited to the wallet and `creditTxnId` links the
 * resulting ledger row.
 *
 * `amountPaise` is stored in paise (Razorpay's unit) to avoid float rounding.
 * For an Apple IAP row it is Apple's `price` (milli-units) divided by 10.
 *
 * `provider` says how the money was charged. RAZORPAY is the default — Android,
 * web and auctions — so every row written before Apple IAP existed stays valid
 * without a migration. APPLE rows are iOS wallet top-ups bought with StoreKit 2
 * and carry the `apple*` fields instead of a razorpayOrderId.
 *
 * `purpose` says what was bought. TOPUP is the token wallet path (both
 * providers); PLAN is a credit pack, fulfilled by crediting `planSnapshot.quotas`
 * into the user's Entitlement. The default is TOPUP so every row written before
 * credit packs existed stays valid without a migration.
 */
const paymentSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    provider: {
      type: String,
      enum: Object.values(PAYMENT_PROVIDER),
      default: PAYMENT_PROVIDER.RAZORPAY,
    },
    // Required for every provider EXCEPT Apple (an IAP row has no Razorpay
    // order). Uniqueness is enforced by a partial index below, not `unique`
    // here, so the many Apple rows without this field don't collide on null.
    razorpayOrderId: {
      type: String,
      required() {
        return this.provider !== PAYMENT_PROVIDER.APPLE;
      },
    },
    razorpayPaymentId: {
      type: String,
      default: null,
    },
    razorpaySignature: {
      type: String,
      default: null,
    },
    // Apple IAP identifiers (provider === APPLE). `appleTransactionId` is the
    // per-purchase id — the idempotency anchor: unique across all users via the
    // partial index below, so a replay credits once and a different user
    // submitting the same transaction is rejected. `appleOriginalTransactionId`
    // groups a transaction with its refunds/renewals. `appleEnvironment` records
    // whether Production or Sandbox verified it (App Review buys in sandbox).
    appleTransactionId: {
      type: String,
    },
    appleOriginalTransactionId: {
      type: String,
      default: null,
    },
    appleProductId: {
      type: String,
      default: null,
    },
    appleEnvironment: {
      type: String,
      default: null,
    },
    amountPaise: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: 'INR',
    },
    purpose: {
      type: String,
      enum: Object.values(PAYMENT_PURPOSE),
      default: PAYMENT_PURPOSE.TOPUP,
    },
    // Tokens to credit on success (amountPaise / 100 * TOKEN_PER_INR).
    // Only meaningful for TOPUP; zero on a plan purchase.
    tokens: {
      type: Number,
      default: 0,
    },
    // The catalogue plan bought. Null for a custom pack, which has no Plan row.
    planId: {
      type: Schema.Types.ObjectId,
      ref: 'Plan',
      default: null,
    },
    // The auction being paid for. Only set when purpose is AUCTION — this is a
    // winning bidder paying the seller's price, not a purchase from us.
    // Null on a cart checkout, which pays for several at once — see auctionIds.
    auctionId: {
      type: Schema.Types.ObjectId,
      ref: 'Auction',
      default: null,
    },
    // The auctions a cart checkout pays for in one Razorpay order (see
    // auctions/checkout). Empty on every other payment, including a single-
    // device auction win, which still uses `auctionId` above — so existing
    // reads of `payment.auctionId` keep working unchanged.
    auctionIds: {
      type: [{ type: Schema.Types.ObjectId, ref: 'Auction' }],
      default: [],
    },
    // The delivery order this auction payment pays for (see Order.model.js).
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
    },
    /**
     * What was actually sold, frozen at purchase time — this, never the live
     * Plan document, is what gets credited on PAID.
     *
     * Two reasons it has to be a snapshot: an admin editing a plan must not
     * retroactively change a purchase already made (same reasoning as the stored
     * `cost` on ImeiVerificationLog), and a custom pack has no plan row to read
     * back at all.
     */
    planSnapshot: {
      type: new Schema(
        {
          code: String,
          name: String,
          tier: String,
          quotas: { type: Map, of: Number },
          pricePaise: Number,
          discountPercent: Number,
        },
        { _id: false }
      ),
      default: null,
    },
    status: {
      type: String,
      enum: Object.values(PAYMENT_STATUS),
      default: PAYMENT_STATUS.CREATED,
    },
    // Last time we asked Razorpay about this order, and when the buyer was
    // actually given what they paid for — see paymentReconciler.service.js.
    gatewayCheckedAt: { type: Date, default: null },
    fulfilledAt: { type: Date, default: null },
    creditTxnId: {
      type: Schema.Types.ObjectId,
      ref: 'WalletTransaction',
      default: null,
    },
    notes: {
      type: Schema.Types.Mixed,
      default: null,
    },
  },
  { timestamps: true }
);

paymentSchema.index({ userId: 1, createdAt: -1 });
paymentSchema.index({ purpose: 1, status: 1, createdAt: -1 });
paymentSchema.index({ razorpayPaymentId: 1 }, { sparse: true });

// Unique only among rows that actually have the field. A plain `unique: true`
// would treat every Apple row's missing razorpayOrderId (and every Razorpay
// row's missing appleTransactionId) as the value null and collide them, so
// both uniqueness guards are PARTIAL on the field being a string.
//
// NOTE: this replaces the old `razorpayOrderId_1` unique index created by
// `unique: true` on the field. An existing deployment must drop that index and
// re-sync — see scripts/migrate-apple-payment-indexes.js.
paymentSchema.index(
  { razorpayOrderId: 1 },
  { unique: true, partialFilterExpression: { razorpayOrderId: { $type: 'string' } } }
);
paymentSchema.index(
  { appleTransactionId: 1 },
  { unique: true, partialFilterExpression: { appleTransactionId: { $type: 'string' } } }
);

paymentSchema.set('toJSON', {
  transform: (_doc, ret) => {
    ret.id = ret._id;
    delete ret._id;
    delete ret.__v;
    return ret;
  },
});

module.exports = mongoose.model('Payment', paymentSchema);
