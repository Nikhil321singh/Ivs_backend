const mongoose = require('mongoose');
const Order = require('../models/Order.model');
const Auction = require('../models/Auction.model');
const Payment = require('../models/Payment.model');
const notificationService = require('./notification.service');
const { NOTIFICATION_TYPE } = require('../constants/notification');
const { FULFILMENT_STATUS } = require('../constants/auctionEnums');
const ApiError = require('../utils/apiError');
const httpStatus = require('../constants/httpStatus');
const MESSAGES = require('../constants/messages');

/* eslint-disable no-console */

/**
 * Orders: the record of who bought what and where it has to go.
 *
 * One order per sale, created BEFORE payment — there is no sense taking money
 * for something we cannot deliver, and an order with no address is a support
 * ticket waiting to happen. An auction win and a Buy Now create the same shape;
 * only `source` and the price differ.
 */

const rupees = (paise) => `₹${(paise / 100).toLocaleString('en-IN')}`;

const OPEN = { paidAt: null, fulfilmentStatus: { $ne: FULFILMENT_STATUS.CANCELLED } };

const sameDevices = (order, auctionIds) => {
  const have = order.items.map((i) => String(i.auctionId)).sort();
  const want = auctionIds.map(String).sort();
  return have.length === want.length && have.every((id, i) => id === want[i]);
};

/**
 * Opens the order a checkout pays for: one order for the whole checkout,
 * whether it is one device or a cart of several.
 *
 * Tapping Pay again for the same devices reuses the open order (and its order
 * number), and a new address replaces the old one — a buyer correcting their
 * pincode expects exactly that. A checkout over a DIFFERENT set of devices
 * (one dropped out of the cart, or a device now paid for on its own) replaces
 * any open order that shares a device with it, so no device is ever in two
 * open orders. A replaced order is cancelled, not deleted: if its payment is
 * captured after all, markPaid brings it back.
 */
const openForCheckout = async (buyerId, items, { source, shippingAddress, single = null }) => {
  const auctionIds = items.map((i) => i.auctionId);

  // A device already paid for keeps its order; its address can no longer move.
  const paid = await Order.findOne({
    buyerId,
    'items.auctionId': { $in: auctionIds },
    paidAt: { $ne: null },
    fulfilmentStatus: { $ne: FULFILMENT_STATUS.CANCELLED },
  });
  if (paid) {
    if (shippingAddress) throw new ApiError(httpStatus.CONFLICT, MESSAGES.ORDER.ADDRESS_LOCKED);
    return paid;
  }

  const open = await Order.find({ buyerId, 'items.auctionId': { $in: auctionIds }, ...OPEN });

  if (open.length === 1 && sameDevices(open[0], auctionIds)) {
    const [existing] = open;
    if (shippingAddress) {
      existing.shippingAddress = shippingAddress;
      await existing.save();
    }
    return existing;
  }

  const order = await Order.create({
    buyerId,
    source,
    items,
    amountPaise: items.reduce((sum, i) => sum + i.amountPaise, 0),
    shippingAddress,
    ...(single || {}),
  });

  if (open.length) {
    await Order.updateMany(
      { _id: { $in: open.map((o) => o._id) }, ...OPEN },
      {
        fulfilmentStatus: FULFILMENT_STATUS.CANCELLED,
        $push: { notes: { text: `Replaced by ${order.orderNumber} at checkout.` } },
      }
    );
  }

  return order;
};

/** The one-device order for an auction win or a Buy Now. */
const createForAuction = (auction, buyerId, { source, amountPaise, bidId = null, shippingAddress }) =>
  openForCheckout(
    buyerId,
    [
      {
        auctionId: auction._id,
        sellerId: auction.sellerId,
        sellerType: auction.sellerType,
        bidId,
        amountPaise,
      },
    ],
    {
      source,
      shippingAddress,
      // Kept on one-device orders for screens that read them directly.
      single: { auctionId: auction._id, sellerId: auction.sellerId, sellerType: auction.sellerType, bidId },
    }
  );

/** Links the order to the Razorpay payment just opened for it, both ways. */
const attachPayment = async (order, payment) => {
  await Promise.all([
    Order.updateOne(
      { _id: order._id },
      { paymentId: payment._id, razorpayOrderId: payment.razorpayOrderId }
    ),
    Payment.updateOne({ _id: payment._id }, { orderId: order._id }),
  ]);
};

/**
 * Marks the order paid once the money is confirmed. Found through the payment
 * itself; payments made before orders were linked fall back to the buyer's
 * open order for the device.
 *
 * An order replaced at checkout (cancelled, unpaid) is brought back if its own
 * payment arrives after all — that is the order the buyer actually paid — and
 * whatever replaced it is cancelled instead.
 */
const markPaid = async (payment) => {
  const update = {
    paidAt: new Date(),
    paymentId: payment._id,
    razorpayOrderId: payment.razorpayOrderId,
    fulfilmentStatus: FULFILMENT_STATUS.PENDING,
  };

  let order = payment.orderId
    ? await Order.findOneAndUpdate({ _id: payment.orderId, paidAt: null }, update, { new: true })
    : null;

  if (!order && !payment.orderId) {
    const auctionIds = payment.auctionIds?.length ? payment.auctionIds : [payment.auctionId];
    order = await Order.findOneAndUpdate(
      { buyerId: payment.userId, 'items.auctionId': { $in: auctionIds }, ...OPEN },
      update,
      { new: true }
    );
  }

  if (!order) return null;

  await Order.updateMany(
    {
      _id: { $ne: order._id },
      buyerId: order.buyerId,
      'items.auctionId': { $in: order.items.map((i) => i.auctionId) },
      ...OPEN,
    },
    {
      fulfilmentStatus: FULFILMENT_STATUS.CANCELLED,
      $push: { notes: { text: `Paid for under ${order.orderNumber}.` } },
    }
  );

  return order;
};

/** Cancels a buyer's still-unpaid order for an auction — used when a Buy Now
 *  payment is refunded because the device was no longer available. Only ever
 *  touches an unpaid order, so it can never cancel a completed sale. */
const cancelUnpaidForBuyer = async (auctionId, buyerId) => {
  const order = await Order.findOneAndUpdate(
    { 'items.auctionId': auctionId, buyerId, ...OPEN },
    { fulfilmentStatus: FULFILMENT_STATUS.CANCELLED },
    { new: true }
  );

  return order;
};

/**
 * `.lean()` skips the schema's toJSON transform, so a lean row carries `_id`
 * where every other endpoint in this API returns `id`. Reshaping here keeps the
 * contract consistent rather than making one screen special.
 */
const withId = (row) => (row ? { ...row, id: String(row._id) } : row);

const DEVICE_FIELDS = 'device photos status';

const getForBuyer = async (buyerId, { page = 1, limit = 20, status = null } = {}) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (safePage - 1) * safeLimit;

  const query = { buyerId };
  if (status) query.fulfilmentStatus = status;

  const [items, total] = await Promise.all([
    Order.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(safeLimit)
      .populate('auctionId', DEVICE_FIELDS)
      .populate('items.auctionId', DEVICE_FIELDS)
      .lean(),
    Order.countDocuments(query),
  ]);

  return {
    items: items.map(withId),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
};

const getByIdForBuyer = async (buyerId, orderId) => {
  // A malformed id is "no such order", not a server-side cast error. Without
  // this, /orders/garbage surfaces a Mongoose CastError as a confusing 400.
  if (!mongoose.isValidObjectId(orderId)) {
    throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.ORDER.NOT_FOUND);
  }

  const order = await Order.findOne({ _id: orderId, buyerId })
    .populate('auctionId', `${DEVICE_FIELDS} diagnosisReport`)
    .populate('items.auctionId', `${DEVICE_FIELDS} diagnosisReport`)
    .lean();

  if (!order) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.ORDER.NOT_FOUND);

  return withId(order);
};

/* ------------------------------------------------------------------ *
 * Admin
 * ------------------------------------------------------------------ */

const list = async ({ page = 1, limit = 20, status = null, search = null } = {}) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (safePage - 1) * safeLimit;

  const query = {};
  if (status) query.fulfilmentStatus = status;
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    query.$or = [
      { orderNumber: rx },
      { 'shippingAddress.name': rx },
      { 'shippingAddress.phone': rx },
      { 'shippingAddress.pincode': rx },
    ];
  }

  const [items, total] = await Promise.all([
    Order.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(safeLimit)
      .populate('buyerId', 'name mobile')
      .populate('sellerId', 'name mobile')
      .populate('auctionId', DEVICE_FIELDS)
      .populate('items.auctionId', DEVICE_FIELDS)
      .populate('paymentId', 'razorpayPaymentId razorpayOrderId amountPaise status')
      .lean(),
    Order.countDocuments(query),
  ]);

  return {
    items: items.map(withId),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
};

const VALID_TRANSITIONS = Object.freeze({
  [FULFILMENT_STATUS.PENDING]: [FULFILMENT_STATUS.DISPATCHED, FULFILMENT_STATUS.CANCELLED],
  [FULFILMENT_STATUS.DISPATCHED]: [FULFILMENT_STATUS.DELIVERED, FULFILMENT_STATUS.CANCELLED],
  [FULFILMENT_STATUS.DELIVERED]: [],
  [FULFILMENT_STATUS.CANCELLED]: [],
});

/**
 * Moves an order along and tells the buyer.
 *
 * Transitions are checked rather than free-form: DELIVERED is terminal, and an
 * order cannot jump from PENDING straight to DELIVERED without someone having
 * marked it dispatched — which is exactly the gap a buyer asking "where is my
 * phone" falls into.
 */
const updateFulfilment = async (orderId, { status, note }, adminId) => {
  const order = await Order.findById(orderId).populate('items.auctionId', 'device');
  if (!order) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.ORDER.NOT_FOUND);

  if (status && status !== order.fulfilmentStatus) {
    const allowed = VALID_TRANSITIONS[order.fulfilmentStatus] || [];
    if (!allowed.includes(status)) {
      throw new ApiError(httpStatus.CONFLICT, MESSAGES.ORDER.INVALID_TRANSITION, [
        {
          field: 'status',
          message: `An order that is ${order.fulfilmentStatus} cannot become ${status}.`,
          from: order.fulfilmentStatus,
          allowed,
        },
      ]);
    }

    order.fulfilmentStatus = status;
    if (status === FULFILMENT_STATUS.DISPATCHED) order.dispatchedAt = new Date();
    if (status === FULFILMENT_STATUS.DELIVERED) order.deliveredAt = new Date();
  }

  if (note) order.notes.push({ text: note, adminId });

  await order.save();

  if (status) {
    const [only] = order.items;
    const deviceLabel =
      order.items.length === 1
        ? `${only.auctionId?.device?.brand || ''} ${only.auctionId?.device?.model || ''}`.trim()
        : `${order.items.length} devices`;
    const label = `Order ${order.orderNumber}${deviceLabel ? ` (${deviceLabel})` : ''}`;

    const copy = {
      [FULFILMENT_STATUS.DISPATCHED]: ['On its way', `${label} has been dispatched.`],
      [FULFILMENT_STATUS.DELIVERED]: ['Delivered', `${label} has been delivered. Enjoy it.`],
      [FULFILMENT_STATUS.CANCELLED]: [
        'Order cancelled',
        `${label} was cancelled. Our team will be in touch.`,
      ],
    }[status];

    if (copy) {
      try {
        await notificationService.notifyUser(order.buyerId, {
          title: copy[0],
          body: copy[1],
          type: NOTIFICATION_TYPE.AUCTION,
          data: { orderId: String(order._id), orderNumber: order.orderNumber, fulfilmentStatus: status },
        });
      } catch (err) {
        console.error('[Order] notification failed', String(order._id), err.message);
      }
    }
  }

  return order;
};

/** What Grest owes each vendor — the settlement view, since there is no payout. */
const vendorSettlement = async () => {
  const rows = await Order.aggregate([
    // Per device, not per order: one cart order can hold devices from
    // several sellers, and each is owed only for their own.
    { $match: { paidAt: { $ne: null }, 'items.sellerType': 'VENDOR' } },
    { $unwind: '$items' },
    { $match: { 'items.sellerType': 'VENDOR' } },
    {
      $group: {
        _id: '$items.sellerId',
        orders: { $addToSet: '$_id' },
        devices: { $sum: 1 },
        grossPaise: { $sum: '$items.amountPaise' },
      },
    },
    { $sort: { grossPaise: -1 } },
  ]);

  await Auction.populate(rows, { path: '_id', select: 'name', model: 'User' });

  return rows.map((row) => ({
    seller: row._id,
    orders: row.orders.length,
    devices: row.devices,
    grossPaise: row.grossPaise,
    grossInr: row.grossPaise / 100,
  }));
};

module.exports = {
  openForCheckout,
  createForAuction,
  attachPayment,
  markPaid,
  cancelUnpaidForBuyer,
  getForBuyer,
  getByIdForBuyer,
  list,
  updateFulfilment,
  vendorSettlement,
  rupees,
};
