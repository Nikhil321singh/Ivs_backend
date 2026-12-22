const { createAuctionUser, createLiveAuction, asUser } = require('./helpers/factory');
const { stubCreateOrder, buildWebhook } = require('./helpers/razorpay');
const { app, request } = require('./helpers/factory');
const auctionCloser = require('../src/services/auctionCloser.service');
const orderNumber = require('../src/utils/orderNumber');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');

const ADDRESS = {
  name: 'Priya Sharma', phone: '9876543210', line1: '12 MG Road',
  city: 'Pune', state: 'Maharashtra', pincode: '411001',
};
const OTHER_ADDRESS = { ...ADDRESS, pincode: '411002' };

const winAuction = async (sellerId, winnerToken, amountPaise = 1000000) => {
  const auction = await createLiveAuction(sellerId);
  await asUser(winnerToken).post(`/api/v1/auctions/${auction._id}/bids`).send({ amountPaise });
  await Auction.updateOne({ _id: auction._id }, { endAt: new Date(Date.now() - 1000) });
  await auctionCloser.closeAuction(auction._id);
  return Auction.findById(auction._id);
};
const checkout = (token, auctions, orderId, address = ADDRESS) => {
  stubCreateOrder(orderId);
  return asUser(token)
    .post('/api/v1/auctions/checkout')
    .send({ auctionIds: auctions.map((a) => String(a._id)), shippingAddress: address });
};
const capture = (orderId, payId) => {
  const { body, signature } = buildWebhook('payment.captured', orderId, payId);
  return request(app).post('/api/v1/wallet/webhook/razorpay')
    .set('x-razorpay-signature', signature).set('Content-Type', 'application/json').send(body);
};

describe('order numbers', () => {
  it('formats BD-year/month/sequence in India time and restarts each month', async () => {
    // 31 Dec 19:00 UTC is already 1 Jan 00:30 in India.
    expect(orderNumber.monthOf(new Date('2026-12-31T19:00:00Z'))).toEqual({ year: '2027', month: '01' });
    expect(await orderNumber.next(new Date('2026-11-15T06:00:00Z'))).toBe('BD-2026/11/001');
    expect(await orderNumber.next(new Date('2026-11-20T06:00:00Z'))).toBe('BD-2026/11/002');
    expect(await orderNumber.next(new Date('2026-12-01T06:00:00Z'))).toBe('BD-2026/12/001');
    expect(orderNumber.format({ year: '2026', month: '12' }, 1234)).toBe('BD-2026/12/1234');
  });

  it('never hands out the same number twice under concurrency', async () => {
    const at = new Date('2026-10-10T06:00:00Z');
    const numbers = await Promise.all(Array.from({ length: 20 }, () => orderNumber.next(at)));
    expect(new Set(numbers).size).toBe(20);
  });
});

describe('cart order', () => {
  it('reuses the same order and number when Pay is tapped again, updating the address', async () => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const wins = [await winAuction(seller.user._id, buyer.token), await winAuction(seller.user._id, buyer.token)];

    const first = await checkout(buyer.token, wins, 'order_again_1');
    const second = await checkout(buyer.token, wins, 'order_again_2', OTHER_ADDRESS);

    expect(second.body.data.orderNumber).toBe(first.body.data.orderNumber);
    const orders = await Order.find({ buyerId: buyer.user._id });
    expect(orders).toHaveLength(1);
    expect(orders[0].shippingAddress.pincode).toBe('411002');
    expect(orders[0].razorpayOrderId).toBe('order_again_2');
  });

  it('replaces the order when the cart changes, and revives it if the old checkout is paid', async () => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const [a, b] = [await winAuction(seller.user._id, buyer.token), await winAuction(seller.user._id, buyer.token)];

    const both = await checkout(buyer.token, [a, b], 'order_both');
    const onlyA = await checkout(buyer.token, [a], 'order_only_a');
    expect(onlyA.body.data.orderNumber).not.toBe(both.body.data.orderNumber);
    expect((await Order.findOne({ orderNumber: both.body.data.orderNumber })).fulfilmentStatus).toBe('CANCELLED');

    // The buyer pays the first checkout after all (another tab).
    await capture('order_both', 'pay_both');

    const paid = await Order.findOne({ orderNumber: both.body.data.orderNumber });
    expect(paid.paidAt).toBeTruthy();
    expect(paid.fulfilmentStatus).toBe('PENDING');
    expect((await Order.findOne({ orderNumber: onlyA.body.data.orderNumber })).fulfilmentStatus).toBe('CANCELLED');
    const payment = await Payment.findOne({ razorpayOrderId: 'order_both' });
    expect(String(payment.orderId)).toBe(String(paid._id));
  });
});

describe('single-device orders', () => {
  it('gives a won-auction payment one order with one item, a number and the Razorpay id', async () => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const won = await winAuction(seller.user._id, buyer.token, 1100000);
    stubCreateOrder('order_single');

    const res = await asUser(buyer.token).post(`/api/v1/auctions/${won._id}/pay`).send({ shippingAddress: ADDRESS });

    expect(res.status).toBe(201);
    const order = await Order.findOne({ buyerId: buyer.user._id });
    expect(res.body.data.orderNumber).toBe(order.orderNumber);
    expect(order.items).toHaveLength(1);
    expect(order.items[0].amountPaise).toBe(1100000);
    expect(String(order.auctionId)).toBe(String(won._id));
    expect(order.razorpayOrderId).toBe('order_single');
  });

  it('numbers an order created the old way, with only a device id', async () => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const auction = await createLiveAuction(seller.user._id);
    const order = await Order.create({
      auctionId: auction._id, buyerId: buyer.user._id, sellerId: seller.user._id,
      sellerType: 'VENDOR', source: 'AUCTION_WIN', amountPaise: 500000,
    });
    expect(order.orderNumber).toMatch(/^BD-/);
    expect(order.items).toHaveLength(1);
    expect(String(order.items[0].auctionId)).toBe(String(auction._id));
  });
});
