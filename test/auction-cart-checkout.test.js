const mongoose = require('mongoose');
const { app, request, createAuctionUser, createLiveAuction, asUser } = require('./helpers/factory');
const { stubCreateOrder, buildWebhook } = require('./helpers/razorpay');
const auctionCloser = require('../src/services/auctionCloser.service');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const ADDRESS = {
  name: 'Priya Sharma',
  phone: '9876543210',
  line1: '12 MG Road',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
};

/** A LIVE auction won by `winnerToken`, closed into PAYMENT_PENDING. */
const winAuction = async (sellerId, winnerToken, amountPaise = 1000000) => {
  const auction = await createLiveAuction(sellerId);
  await asUser(winnerToken).post(`/api/v1/auctions/${auction._id}/bids`).send({ amountPaise });
  await Auction.updateOne({ _id: auction._id }, { endAt: new Date(Date.now() - 1000) });
  await auctionCloser.closeAuction(auction._id);
  return Auction.findById(auction._id);
};

describe('auction cart checkout', () => {
  it('previews a cart of two wins with a correct running total and nothing dropped', async () => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const a = await winAuction(seller.user._id, buyer.token, 1000000);
    const b = await winAuction(seller.user._id, buyer.token, 1200000);

    const res = await asUser(buyer.token)
      .post('/api/v1/auctions/checkout/preview')
      .send({ auctionIds: [String(a._id), String(b._id)] });

    expect(res.status).toBe(200);
    expect(res.body.data.payable).toHaveLength(2);
    expect(res.body.data.dropped).toHaveLength(0);
    expect(res.body.data.totalPaise).toBe(2200000);
  });

  it('pays for every item in one Razorpay order and marks every auction SOLD on capture', async () => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const a = await winAuction(seller.user._id, buyer.token, 1000000);
    const b = await winAuction(seller.user._id, buyer.token, 1200000);
    stubCreateOrder('order_cart_1');

    const res = await asUser(buyer.token)
      .post('/api/v1/auctions/checkout')
      .send({ auctionIds: [String(a._id), String(b._id)], shippingAddress: ADDRESS });

    expect(res.status).toBe(201);
    expect(res.body.data.amount).toBe(2200000);
    expect(res.body.data.dropped).toHaveLength(0);
    expect(res.body.data.orderId).toBe('order_cart_1');

    const payment = await Payment.findOne({ razorpayOrderId: 'order_cart_1' });
    expect(payment.auctionIds.map(String).sort()).toEqual([String(a._id), String(b._id)].sort());

    const { body, signature } = buildWebhook('payment.captured', 'order_cart_1', 'pay_cart_1');
    await request(app)
      .post('/api/v1/wallet/webhook/razorpay')
      .set('x-razorpay-signature', signature)
      .set('Content-Type', 'application/json')
      .send(body);

    const [soldA, soldB] = await Promise.all([Auction.findById(a._id), Auction.findById(b._id)]);
    expect(soldA.status).toBe(AUCTION_STATUS.SOLD);
    expect(soldB.status).toBe(AUCTION_STATUS.SOLD);
    expect(String(soldA.paymentId)).toBe(String(payment._id));
    expect(String(soldB.paymentId)).toBe(String(payment._id));

    const [orderA, orderB] = await Promise.all([
      Order.findOne({ auctionId: a._id }),
      Order.findOne({ auctionId: b._id }),
    ]);
    expect(orderA.paidAt).toBeTruthy();
    expect(orderB.paidAt).toBeTruthy();
    // Each order keeps its own device price, never the combined cart total.
    expect(orderA.amountPaise).toBe(1000000);
    expect(orderB.amountPaise).toBe(1200000);
  });

  it('drops an item reassigned to another bidder and charges only for what is left', async () => {
    const seller = await createAuctionUser();
    const winner = await createAuctionUser();
    const next = await createAuctionUser();
    const auction = await createLiveAuction(seller.user._id);

    await asUser(next.token).post(`/api/v1/auctions/${auction._id}/bids`).send({ amountPaise: 1000000 });
    await asUser(winner.token).post(`/api/v1/auctions/${auction._id}/bids`).send({ amountPaise: 1050000 });
    await Auction.updateOne({ _id: auction._id }, { endAt: new Date(Date.now() - 1000) });
    await auctionCloser.closeAuction(auction._id);
    // The window lapses and the sweep cascades the offer to the second bidder.
    await Auction.updateOne({ _id: auction._id }, { paymentDueAt: new Date(Date.now() - 1000) });
    await auctionCloser.expireUnpaid();

    const stillOwned = await winAuction(seller.user._id, winner.token, 1050000);
    stubCreateOrder('order_cart_partial');

    const res = await asUser(winner.token)
      .post('/api/v1/auctions/checkout')
      .send({ auctionIds: [String(auction._id), String(stillOwned._id)], shippingAddress: ADDRESS });

    expect(res.status).toBe(201);
    expect(res.body.data.amount).toBe(1050000);
    expect(res.body.data.dropped).toEqual([{ auctionId: String(auction._id), reason: 'REASSIGNED' }]);
  });

  it('refuses checkout with nothing payable, and never calls Razorpay', async () => {
    const buyer = await createAuctionUser();
    const fakeId = new mongoose.Types.ObjectId();

    const res = await asUser(buyer.token)
      .post('/api/v1/auctions/checkout')
      .send({ auctionIds: [String(fakeId)], shippingAddress: ADDRESS });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CART_NOTHING_PAYABLE');
  });

  it('refuses more than 20 items', async () => {
    const buyer = await createAuctionUser();
    const auctionIds = Array.from({ length: 21 }, () => String(new mongoose.Types.ObjectId()));

    const res = await asUser(buyer.token)
      .post('/api/v1/auctions/checkout')
      .send({ auctionIds, shippingAddress: ADDRESS });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CART_TOO_MANY');
  });
});
