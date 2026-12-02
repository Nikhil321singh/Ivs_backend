const mongoose = require('mongoose');
const { ORDER_SOURCE } = require('../constants/auctionEnums');

const { Schema } = mongoose;

const NEFT_SETTLEMENT_STATUS = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
});

const OFFLINE_PAYMENT_METHOD = Object.freeze({
  NEFT: 'NEFT',
  IMPS: 'IMPS',
  MANUAL: 'MANUAL',
});

/**
 * A maker-checker record for settling an off-platform (NEFT / IMPS / manual
 * bank) payment against an auction, so admins can do it without a developer
 * running a script.
 *
 * One admin records it (PENDING); a *different* admin approves it — at which
 * point the proven off-platform write runs (a PAID Payment + an Order + the
 * Auction flipped to SOLD). Separation of duties: the maker can never approve
 * or reject their own record. `amountPaise`/`buyerId` are frozen at record time
 * from the auction, so an edit to the auction afterwards cannot change what was
 * approved.
 */
const neftSettlementSchema = new Schema(
  {
    auctionId: { type: Schema.Types.ObjectId, ref: 'Auction', required: true },
    // Reuses ORDER_SOURCE: AUCTION_WIN (a PAYMENT_PENDING win) or BUY_NOW
    // (a SCHEDULED listing bought off-platform).
    kind: { type: String, enum: Object.values(ORDER_SOURCE), required: true },
    buyerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    amountPaise: { type: Number, required: true },
    // The bank transaction reference. Stored again on the Payment's
    // razorpayPaymentId so it shows on the admin Payments statement as BANK_IMPS.
    bankRef: { type: String, required: true, trim: true },
    method: {
      type: String,
      enum: Object.values(OFFLINE_PAYMENT_METHOD),
      default: OFFLINE_PAYMENT_METHOD.NEFT,
    },
    status: {
      type: String,
      enum: Object.values(NEFT_SETTLEMENT_STATUS),
      default: NEFT_SETTLEMENT_STATUS.PENDING,
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'Admin', required: true },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'Admin', default: null },
    reviewedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: null },
    // Filled on approval — the rows the settlement produced.
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment', default: null },
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', default: null },
  },
  { timestamps: true }
);

// At most one APPROVED settlement per auction — a hard backstop against
// settling (and so selling) the same device twice, even under a race.
neftSettlementSchema.index(
  { auctionId: 1 },
  { unique: true, partialFilterExpression: { status: NEFT_SETTLEMENT_STATUS.APPROVED } }
);

neftSettlementSchema.set('toJSON', {
  transform: (_doc, ret) => {
    ret.id = ret._id;
    delete ret._id;
    delete ret.__v;
    return ret;
  },
});

module.exports = mongoose.model('NeftSettlement', neftSettlementSchema);
module.exports.NEFT_SETTLEMENT_STATUS = NEFT_SETTLEMENT_STATUS;
module.exports.OFFLINE_PAYMENT_METHOD = OFFLINE_PAYMENT_METHOD;
