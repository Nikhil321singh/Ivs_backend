const Auction = require('../../models/Auction.model');
const Order = require('../../models/Order.model');
const Payment = require('../../models/Payment.model');
const User = require('../../models/User.model');
const Bid = require('../../models/Bid.model');
const NeftSettlement = require('../../models/NeftSettlement.model');
const {
  NEFT_SETTLEMENT_STATUS,
  OFFLINE_PAYMENT_METHOD,
} = require('../../models/NeftSettlement.model');
const { AUCTION_STATUS, BID_STATUS, ORDER_SOURCE, FULFILMENT_STATUS } = require('../../constants/auctionEnums');
const { PAYMENT_STATUS } = require('../../constants/walletEnums');
const { PAYMENT_PURPOSE } = require('../../constants/entitlementEnums');
const ApiError = require('../../utils/apiError');
const { deviceSearchQuery, escapeRegex, normalise, isMobile } = require('../../utils/deviceSearch');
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

// A reserved Buy Now (BUY_NOW_RESERVED) can be settled too: the buyer clicked
// Buy Now in the app and then paid by NEFT/IMPS instead of Razorpay. The buyer
// and price are the reservation's own, and the order the click created (with the
// buyer's shipping address) is the one that gets marked paid.
//
// Recording such a settlement HOLDS the reservation (paymentDueAt -> null) so the
// sweeper does not hand the device back to the market while a second admin is
// still verifying the bank transfer. Rejecting it releases the hold.
const isReservedBuyNow = (auction, kind) =>
  kind === ORDER_SOURCE.BUY_NOW && auction.status === AUCTION_STATUS.BUY_NOW_RESERVED;

/**
 * Orders that still count against settling an auction. A CANCELLED order that
 * never took money (e.g. an abandoned Buy Now click) is history, not a sale, so
 * it must not block recording a NEFT. A paid order always counts.
 */
const liveOrderQuery = (auctionId) => ({
  auctionId,
  $or: [{ paidAt: { $ne: null } }, { fulfilmentStatus: { $ne: FULFILMENT_STATUS.CANCELLED } }],
});

/** The buyer's most recently saved delivery address, shaped for an Order, or null. */
const buyerSavedAddress = async (buyerId) => {
  const user = await User.findById(buyerId).select('addresses').lean();
  const last = user?.addresses?.[user.addresses.length - 1];
  if (!last) return null;
  const { name, phone, line1, line2, landmark, city, state, pincode } = last;
  // Order's address schema requires these; a partial one would fail the create
  // after the PAID payment is already written, so skip it instead.
  if (![name, phone, line1, city, state, pincode].every(Boolean)) return null;
  return { name, phone, line1, line2: line2 || null, landmark: landmark || null, city, state, pincode };
};

/** The reserved buyer's open (unpaid, not cancelled) order, if any. */
const reservedOrder = (auction, buyerId) =>
  Order.findOne({
    auctionId: auction._id,
    buyerId,
    paidAt: null,
    fulfilmentStatus: { $ne: FULFILMENT_STATUS.CANCELLED },
  });

/**
 * Record a pending off-platform settlement (the "maker" step). Validates the
 * auction is in a shape that can be settled and freezes buyer + amount from it.
 * Refuses if the auction already has an order or a live (non-rejected)
 * settlement, so a device is never double-entered or reassigned.
 */
const record = async ({ auctionId, kind, bankRef, method, buyerMobile }, adminId) => {
  const auction = await Auction.findById(auctionId).lean();
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  const reserved = isReservedBuyNow(auction, kind);

  // A reserved Buy Now already has the buyer's unpaid order from the click; only
  // a PAID order blocks it. Anything else must have no live order (an unpaid
  // CANCELLED one is ignored).
  const existingOrder = await Order.findOne(
    reserved ? { auctionId: auction._id, paidAt: { $ne: null } } : liveOrderQuery(auction._id)
  ).lean();
  if (existingOrder) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_ALREADY_ORDERED);

  const paidPayment = await Payment.exists({ auctionId: auction._id, status: PAYMENT_STATUS.PAID });
  if (paidPayment) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_ALREADY_ORDERED);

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
  } else if (reserved) {
    // The buyer is the one holding the reservation; the operator does not name one.
    if (!auction.winnerId) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_SETTLEABLE);
    buyerId = auction.winnerId;
    amountPaise = auction.salePricePaise ?? auction.buyNowPricePaise;
  } else {
    // BUY_NOW: a SCHEDULED listing bought off-platform; the buyer is whoever the
    // operator names, since no winner was ever decided on the platform.
    if (!buyerMobile) {
      throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.ADMIN.NEFT_BUYER_REQUIRED, [
        { field: 'buyerMobile', message: MESSAGES.ADMIN.NEFT_BUYER_REQUIRED },
      ]);
    }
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

  if (reserved) {
    // Hold the reservation, atomically and only while it is still this buyer's.
    // If it lapsed (or the buyer's Razorpay payment completed) a moment ago,
    // nothing is recorded.
    const held = await Auction.findOneAndUpdate(
      { _id: auction._id, status: AUCTION_STATUS.BUY_NOW_RESERVED, winnerId: buyerId },
      { $set: { paymentDueAt: null } }
    );
    if (!held) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_SETTLEABLE);
  }

  try {
    return await NeftSettlement.create({
      auctionId: auction._id,
      kind,
      buyerId,
      amountPaise,
      bankRef,
      method: method || OFFLINE_PAYMENT_METHOD.NEFT,
      createdBy: adminId,
    });
  } catch (err) {
    if (reserved) await releaseHold(auction._id, buyerId);
    throw err;
  }
};

/**
 * Lets the sweeper release a reservation that was held for NEFT: setting the
 * deadline to now makes the next sweep revert it to LIVE and tell the buyer,
 * exactly as an unpaid reservation would be.
 */
const releaseHold = (auctionId, buyerId) =>
  Auction.updateOne(
    { _id: auctionId, status: AUCTION_STATUS.BUY_NOW_RESERVED, winnerId: buyerId, paymentDueAt: null },
    { $set: { paymentDueAt: new Date() } }
  );

const list = async ({ page = 1, limit = 20, status, search = null } = {}) => {
  const query = {};
  if (status) query.status = status;
  const text = normalise(search);
  if (text) {
    // Settlements carry no device fields — match through their auction's
    // device (model words or IMEI), plus the buyer's mobile or the bank ref.
    const ors = [{ bankRef: new RegExp(escapeRegex(text), 'i') }];
    const auctionIds = await Auction.find(deviceSearchQuery(text)).distinct('_id');
    if (auctionIds.length) ors.push({ auctionId: { $in: auctionIds } });
    if (isMobile(text)) {
      const buyerIds = await User.find({ mobile: text.replace(/[\s-]/g, '') }).distinct('_id');
      if (buyerIds.length) ors.push({ buyerId: { $in: buyerIds } });
    }
    query.$or = ors;
  }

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

  const reserved = isReservedBuyNow(auction, settlement.kind);

  const existingOrder = await Order.findOne(
    reserved ? { auctionId: auction._id, paidAt: { $ne: null } } : liveOrderQuery(auction._id)
  ).lean();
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

  // A reserved Buy Now reuses the order the buyer's click created — it carries
  // their shipping address. Everything else gets a fresh order.
  const openOrder = reserved ? await reservedOrder(auction, settlement.buyerId) : null;
  let order;
  if (openOrder) {
    order = await Order.findOneAndUpdate(
      { _id: openOrder._id, paidAt: null },
      { $set: { paidAt: ts, paymentId: payment._id, amountPaise: settlement.amountPaise } },
      { new: true }
    );
    if (!order) {
      await Payment.deleteOne({ _id: payment._id });
      throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_ALREADY_ORDERED);
    }
  } else {
    // No checkout ran, so nobody picked an address. Use the buyer's most
    // recently saved one, so the order can ship and the invoice has a Bill-to.
    order = await Order.create({
      auctionId: auction._id,
      buyerId: settlement.buyerId,
      sellerId: auction.sellerId,
      sellerType: auction.sellerType,
      source: settlement.kind,
      amountPaise: settlement.amountPaise,
      bidId: isWin ? auction.winningBidId : null,
      paymentId: payment._id,
      paidAt: ts,
      shippingAddress: await buyerSavedAddress(settlement.buyerId),
    });
  }

  let filter;
  if (isWin) filter = { _id: auction._id, status: { $in: WIN_SETTLEABLE } };
  else if (reserved) {
    filter = { _id: auction._id, status: AUCTION_STATUS.BUY_NOW_RESERVED, winnerId: settlement.buyerId };
  } else filter = { _id: auction._id, status: { $in: BUY_NOW_SETTLEABLE } };

  let set;
  if (reserved) {
    set = {
      status: AUCTION_STATUS.SOLD,
      winningBidId: null,
      salePricePaise: settlement.amountPaise,
      soldAt: ts,
      closedAt: ts,
      paymentId: payment._id,
      paymentDueAt: null,
    };
  } else set = isWin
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
    if (openOrder) {
      await Order.updateOne(
        { _id: order._id },
        { $set: { paidAt: null, paymentId: openOrder.paymentId ?? null, amountPaise: openOrder.amountPaise } }
      );
    } else {
      await Order.deleteOne({ _id: order._id });
    }
    await Payment.deleteOne({ _id: payment._id });
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.ADMIN.NEFT_NOT_SETTLEABLE);
  }

  // The device went to the Buy Now buyer: anyone who bid before the click has
  // lost (as completeSale does for a Razorpay Buy Now), so their bids stop
  // showing as ongoing.
  if (reserved) {
    await Bid.updateMany({ auctionId: auction._id }, { $set: { status: BID_STATUS.LOST } });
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

  settlement.status = NEFT_SETTLEMENT_STATUS.REJECTED;
  settlement.rejectionReason = reason;
  settlement.reviewedBy = adminId;
  settlement.reviewedAt = new Date();
  await settlement.save();

  // If this settlement was holding a Buy Now reservation, let it go.
  if (settlement.kind === ORDER_SOURCE.BUY_NOW) await releaseHold(settlement.auctionId, settlement.buyerId);

  return settlement;
};

module.exports = { record, list, approve, reject };
