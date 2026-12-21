const Auction = require('../models/Auction.model');
const Payment = require('../models/Payment.model');
const razorpay = require('./providers/razorpayProvider');
const auctionCloser = require('./auctionCloser.service');
const orderService = require('./order.service');
const { PAYMENT_PURPOSE } = require('../constants/entitlementEnums');
const { AUCTION_STATUS, ORDER_SOURCE, CART_DROP_REASON } = require('../constants/auctionEnums');
const ApiError = require('../utils/apiError');
const httpStatus = require('../constants/httpStatus');
const MESSAGES = require('../constants/messages');

/* eslint-disable no-console */

/**
 * Paying for several auction wins in one Razorpay checkout.
 *
 * Buy Now is NOT part of this: it is its own instant-purchase flow with its
 * own 10-minute reservation, and mixing the two would mean reconciling two
 * different reservation models in one basket. This only ever touches auctions
 * a user WON by bidding and has not yet paid for — the same "awaiting
 * payment" set createPaymentOrder (single-device) already pays for one at a
 * time, see auctionPayment.service.js.
 *
 * Nothing here holds a NEW lock on the auction: the winner's existing
 * payment window (`paymentDueAt`, set when the auction closed) is already the
 * authority that keeps the device theirs to pay for. Checkout just re-checks
 * it at the moment of charging, same as the single-device path, and bounds the
 * Razorpay order itself to a short window (CART_PAYMENT_WINDOW_MS) so a stale
 * checkout cannot be completed long after the cart was built.
 */

const CART_MAX_ITEMS = 20;
const CART_PAYMENT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Whether `auction` is something `userId` can pay for right now as a cart
 * item, and at what price. Mirrors the checks auctionPayment.service.js's
 * createOrder runs for a single device, but returns a reason instead of
 * throwing — a dropped cart item is normal, not an error.
 */
const evaluateForCart = (auction, userId) => {
  if (!auction) return { reason: CART_DROP_REASON.NOT_PAYABLE };

  if (auction.status === AUCTION_STATUS.SOLD) return { reason: CART_DROP_REASON.NOT_PAYABLE };
  if (
    [AUCTION_STATUS.CANCELLED, AUCTION_STATUS.ENDED_NO_BIDS, AUCTION_STATUS.PAYMENT_EXPIRED].includes(
      auction.status
    )
  ) {
    return { reason: CART_DROP_REASON.NOT_PAYABLE };
  }
  // A Buy Now reservation never belongs in the cart — it is not a bidding win.
  if (auction.buyNowReservation) return { reason: CART_DROP_REASON.NOT_PAYABLE };
  if (auction.status !== AUCTION_STATUS.PAYMENT_PENDING) {
    return { reason: CART_DROP_REASON.NOT_PAYABLE };
  }
  if (String(auction.winnerId) !== String(userId)) {
    // Cascaded to another bidder (second chance), or never this user's win.
    return { reason: CART_DROP_REASON.REASSIGNED };
  }
  if (!auction.winningBidId) return { reason: CART_DROP_REASON.NOT_PAYABLE };
  if (auction.paymentDueAt && auction.paymentDueAt <= new Date()) {
    return { reason: CART_DROP_REASON.EXPIRED };
  }

  // Same rule single-device payment uses: the stored sale price, not the live
  // top of the book — see auctionPayment.service.js createOrder.
  const amountPaise = auction.salePricePaise ?? auction.currentBidPaise;
  if (!amountPaise || amountPaise <= 0) return { reason: CART_DROP_REASON.NOT_PAYABLE };

  return { payable: true, amountPaise };
};

/**
 * Loads each requested auction, lazily closes it (so an auction whose end
 * time just passed settles before it is judged), and classifies it payable or
 * dropped. Shared by preview and checkout so they can never disagree about
 * what is payable at the moment they are called.
 */
const classify = async (userId, auctionIds) => {
  const uniqueIds = [...new Set(auctionIds.map(String))];
  const found = await Auction.find({ _id: { $in: uniqueIds } });
  const byId = new Map(found.map((a) => [String(a._id), a]));

  const payable = [];
  const dropped = [];

  // Sequential: ensureClosed can write to the auction (closing it, cascading
  // the offer down), and a cart is small (≤ the sanity cap on the validator),
  // so there is no benefit to parallelising writes against the same handful
  // of documents.
  for (const id of uniqueIds) {
    // eslint-disable-next-line no-await-in-loop
    let auction = byId.get(id) || null;
    if (auction) {
      // eslint-disable-next-line no-await-in-loop
      auction = await auctionCloser.ensureClosed(auction);
    }

    const result = evaluateForCart(auction, userId);
    if (result.payable) {
      payable.push({ auction, amountPaise: result.amountPaise });
    } else {
      dropped.push({ auctionId: id, reason: result.reason });
    }
  }

  return { payable, dropped };
};

const toPayableItem = ({ auction, amountPaise }) => ({
  auctionId: String(auction._id),
  device: auction.device,
  photo: auction.photos?.[0]?.url || null,
  amountPaise,
});

/**
 * Read-only. No charge, no lock — just today's honest answer to "what would I
 * pay if I checked out this set right now".
 */
const preview = async (userId, auctionIds) => {
  const { payable, dropped } = await classify(userId, auctionIds);

  return {
    payable: payable.map(toPayableItem),
    dropped,
    totalPaise: payable.reduce((sum, item) => sum + item.amountPaise, 0),
  };
};

/**
 * Creates the single Razorpay order that pays for every still-payable item in
 * the cart. Mirrors auctionPayment.service.js createOrder, but over a set:
 * one Order row is created or refreshed per device (so each keeps its own
 * delivery address and price), and one Payment row carries the combined total.
 */
const checkout = async (userId, { auctionIds, shippingAddress }) => {
  if (!razorpay.isConfigured()) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYMENT.NOT_CONFIGURED);
  }

  const uniqueIds = [...new Set(auctionIds.map(String))];
  if (uniqueIds.length > CART_MAX_ITEMS) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      MESSAGES.CART.TOO_MANY_ITEMS,
      [{ field: 'auctionIds', message: MESSAGES.CART.TOO_MANY_ITEMS }],
      'CART_TOO_MANY'
    );
  }

  const { payable, dropped } = await classify(userId, uniqueIds);

  if (!payable.length) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      MESSAGES.CART.NOTHING_PAYABLE,
      [{ field: 'auctionIds', message: MESSAGES.CART.NOTHING_PAYABLE, dropped }],
      'CART_NOTHING_PAYABLE'
    );
  }

  // The order — and the delivery address — is recorded for every item BEFORE
  // any money moves, same reasoning as the single-device path: taking payment
  // for a device with nowhere to send it is how a sale becomes a support
  // ticket. One address for the whole cart, applied to every order in it.
  // eslint-disable-next-line no-restricted-syntax
  for (const { auction, amountPaise } of payable) {
    // eslint-disable-next-line no-await-in-loop
    const order = await orderService.createForAuction(auction, userId, {
      source: ORDER_SOURCE.AUCTION_WIN,
      amountPaise,
      bidId: auction.winningBidId,
      shippingAddress,
    });

    if (!order.shippingAddress) {
      throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.ORDER.ADDRESS_REQUIRED, [
        { field: 'shippingAddress', message: MESSAGES.ORDER.ADDRESS_REQUIRED },
      ]);
    }
  }

  const payableAuctionIds = payable.map(({ auction }) => auction._id);
  const totalPaise = payable.reduce((sum, { amountPaise }) => sum + amountPaise, 0);
  const expiresAt = new Date(Date.now() + CART_PAYMENT_WINDOW_MS);

  // Always a fresh Razorpay order: unlike the single-device path there is no
  // single "the" open payment to reuse once the set of payable items can
  // change between calls. An abandoned CREATED row is harmless — exactly like
  // an abandoned top-up order today.
  const receipt = `cart_${String(userId).slice(-8)}_${Date.now().toString(36)}`;

  let order;
  try {
    order = await razorpay.createOrder({
      amountPaise: totalPaise,
      currency: 'INR',
      receipt,
      notes: {
        userId: String(userId),
        purpose: PAYMENT_PURPOSE.AUCTION,
        cart: 'true',
        itemCount: String(payableAuctionIds.length),
      },
      expiresAt,
    });
  } catch (err) {
    console.error('[Cart] Razorpay order creation failed', err.response?.data || err.message);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYMENT.ORDER_CREATE_FAILED);
  }

  const payment = await Payment.create({
    userId,
    razorpayOrderId: order.id,
    amountPaise: totalPaise,
    currency: 'INR',
    purpose: PAYMENT_PURPOSE.AUCTION,
    tokens: 0,
    auctionIds: payableAuctionIds,
    expiresAt,
    notes: order.notes || null,
  });

  await Auction.updateMany({ _id: { $in: payableAuctionIds } }, { paymentId: payment._id });

  return {
    orderId: order.id,
    amount: totalPaise,
    currency: 'INR',
    razorpayKeyId: razorpay.getKeyId(),
    checkout: razorpay.getCheckoutOptions(),
    dropped,
  };
};

module.exports = { preview, checkout, CART_MAX_ITEMS, CART_PAYMENT_WINDOW_MS };
