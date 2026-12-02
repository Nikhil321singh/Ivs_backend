const Auction = require('../../models/Auction.model');
const Order = require('../../models/Order.model');
const Payment = require('../../models/Payment.model');
const User = require('../../models/User.model');
const NeftSettlement = require('../../models/NeftSettlement.model');
const {
  NEFT_SETTLEMENT_STATUS,
  OFFLINE_PAYMENT_METHOD,
} = require('../../models/NeftSettlement.model');
const { AUCTION_STATUS, ORDER_SOURCE } = require('../../constants/auctionEnums');
const { PAYMENT_STATUS } = require('../../constants/walletEnums');
const { PAYMENT_PURPOSE } = require('../../constants/entitlementEnums');
const ApiError = require('../../utils/apiError');
const httpStatus = require('../../constants/httpStatus');
const MESSAGES = require('../../constants/messages');

/* eslint-disable no-console */

// Statuses from which a win can still be settled off-platform. In practice a
// PAYMENT_EXPIRED auction has winnerId=null (cleared on expiry) and so fails the
// winner check below — but accepting it keeps the guard honest if that ever
// changes.
const WIN_SETTLEABLE = [AUCTION_STATUS.PAYMENT_PENDING, AUCTION_STATUS.PAYMENT_EXPIRED];

// Buy-now off-platform works on a published-but-unsold listing (SCHEDULED) or a
// DRAFT that was sold off-platform before it ever went live — both carry a
// buyNow price and no winner yet.
const BUY_NOW_SETTLEABLE = [AUCTION_STATUS.SCHEDULED, AUCTION_STATUS.DRAFT];

/**
 * Record a pending off-platform settlement (the "maker" step). Validates the
 * auction is in a shape that can be settled and freezes buyer + amount from it.
 * Refuses if the auction already has an order or a live (non-rejected)
 * settlement, so a device is never double-entered or reassigned.
 */
const record = async ({ auctionId, kind, bankRef, method, buyerMobile }, adminId) => {
  const auction = await Auction.findById(auctionId).lean();
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  const existingOrder = await Order.findOne({ auctionId: auction._id }).lean();
  if (existingOrder) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_ALREADY_ORDERED);

  const liveSettlement = await NeftSettlement.findOne({
    auctionId: auction._id,
    status: { $ne: NEFT_SETTLEMENT_STATUS.REJECTED },
  }).lean();
  if (liveSettlement) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_ALREADY_RECORDED);

  let buyerId;
  let amountPaise;

  if (kind === ORDER_SOURCE.AUCTION_WIN) {
    if (!WIN_SETTLEABLE.includes(auction.status) || !auction.winnerId) {
      throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_SETTLEABLE);
    }
    buyerId = auction.winnerId;
    amountPaise = auction.salePricePaise ?? auction.currentBidPaise;
  } else {
    // BUY_NOW: a SCHEDULED listing bought off-platform; the buyer is whoever the
    // operator names, since no winner was ever decided on the platform.
    if (!BUY_NOW_SETTLEABLE.includes(auction.status) || !auction.buyNowPricePaise) {
      throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_SETTLEABLE);
    }
    const buyer = await User.findOne({ mobile: buyerMobile }).select('_id').lean();
    if (!buyer) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.ADMIN.NEFT_BUYER_NOT_FOUND);
    buyerId = buyer._id;
    amountPaise = auction.buyNowPricePaise;
  }

  if (!amountPaise || amountPaise <= 0) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NO_AMOUNT);
  }

  return NeftSettlement.create({
    auctionId: auction._id,
    kind,
    buyerId,
    amountPaise,
    bankRef,
    method: method || OFFLINE_PAYMENT_METHOD.NEFT,
    createdBy: adminId,
  });
};

const list = async ({ page = 1, limit = 20, status } = {}) => {
  const query = {};
  if (status) query.status = status;

  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (safePage - 1) * safeLimit;

  const [items, total] = await Promise.all([
    NeftSettlement.find(query)
      .populate('auctionId', 'device status salePricePaise currentBidPaise buyNowPricePaise')
      .populate('buyerId', 'name mobile countryCode')
      .populate('createdBy', 'email name')
      .populate('reviewedBy', 'email name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    NeftSettlement.countDocuments(query),
  ]);

  return {
    items,
    pagination: { page: safePage, limit: safeLimit, total, pages: Math.ceil(total / safeLimit) || 0 },
  };
};

/**
 * The actual settle — the same write the CLI scripts do, guarded and reversible.
 * Creates a PAID Payment + an Order, then atomically flips the auction to SOLD
 * only while it is still in a settleable state; if it is not (a race, or the
 * auction moved under us), the payment+order just made are rolled back.
 */
const settle = async (settlement) => {
  const auction = await Auction.findById(settlement.auctionId).lean();
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  const existingOrder = await Order.findOne({ auctionId: auction._id }).lean();
  if (existingOrder) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_ALREADY_ORDERED);

  const ts = new Date();
  const isWin = settlement.kind === ORDER_SOURCE.AUCTION_WIN;
  const suffix = String(auction._id).slice(-8);

  const payment = await Payment.create({
    userId: settlement.buyerId,
    razorpayOrderId: `NEFT-${settlement.bankRef}-${suffix}`,
    razorpayPaymentId: settlement.bankRef,
    razorpaySignature: null,
    amountPaise: settlement.amountPaise,
    currency: 'INR',
    purpose: PAYMENT_PURPOSE.AUCTION,
    auctionId: auction._id,
    status: PAYMENT_STATUS.PAID,
    notes: {
      source: settlement.kind,
      method: settlement.method,
      manualPaymentRef: settlement.bankRef,
      manuallyMarkedPaidAt: ts,
      settlementId: String(settlement._id),
    },
  });

  const order = await Order.create({
    auctionId: auction._id,
    buyerId: settlement.buyerId,
    sellerId: auction.sellerId,
    sellerType: auction.sellerType,
    source: settlement.kind,
    amountPaise: settlement.amountPaise,
    bidId: isWin ? auction.winningBidId : null,
    paymentId: payment._id,
    paidAt: ts,
    shippingAddress: null,
  });

  const filter = isWin
    ? { _id: auction._id, status: { $in: WIN_SETTLEABLE } }
    : { _id: auction._id, status: { $in: BUY_NOW_SETTLEABLE } };
  const set = isWin
    ? {
        status: AUCTION_STATUS.SOLD,
        winnerId: settlement.buyerId,
        soldAt: ts,
        paymentId: payment._id,
        paymentDueAt: null,
      }
    : {
        status: AUCTION_STATUS.SOLD,
        winnerId: settlement.buyerId,
        winningBidId: null,
        salePricePaise: settlement.amountPaise,
        soldAt: ts,
        paymentId: payment._id,
        paymentDueAt: null,
      };

  const claimed = await Auction.findOneAndUpdate(filter, { $set: set }, { new: true });
  if (!claimed) {
    await Order.deleteOne({ _id: order._id });
    await Payment.deleteOne({ _id: payment._id });
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_SETTLEABLE);
  }

  console.warn(
    '[Admin] NEFT settlement approved',
    String(settlement._id),
    'auction',
    String(auction._id),
    'ref',
    settlement.bankRef
  );
  return { payment, order };
};

/** The "checker" step. A different admin must approve than the one who made it. */
const approve = async (id, adminId) => {
  const settlement = await NeftSettlement.findById(id);
  if (!settlement) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.ADMIN.NEFT_NOT_FOUND);
  if (settlement.status !== NEFT_SETTLEMENT_STATUS.PENDING) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_PENDING);
  }
  if (String(settlement.createdBy) === String(adminId)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_SELF_REVIEW);
  }

  const { payment, order } = await settle(settlement);

  settlement.status = NEFT_SETTLEMENT_STATUS.APPROVED;
  settlement.reviewedBy = adminId;
  settlement.reviewedAt = new Date();
  settlement.paymentId = payment._id;
  settlement.orderId = order._id;
  await settlement.save();
  return settlement;
};

const reject = async (id, reason, adminId) => {
  const settlement = await NeftSettlement.findById(id);
  if (!settlement) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.ADMIN.NEFT_NOT_FOUND);
  if (settlement.status !== NEFT_SETTLEMENT_STATUS.PENDING) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_PENDING);
  }
  if (String(settlement.createdBy) === String(adminId)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_SELF_REVIEW);
  }

  settlement.status = NEFT_SETTLEMENT_STATUS.REJECTED;
  settlement.rejectionReason = reason;
  settlement.reviewedBy = adminId;
  settlement.reviewedAt = new Date();
  await settlement.save();
  return settlement;
};

module.exports = { record, list, approve, reject };
