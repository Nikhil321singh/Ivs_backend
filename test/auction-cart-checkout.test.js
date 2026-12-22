const mongoose = require('mongoose');
const { app, request, createAuctionUser, createLiveAuction, createAdmin, asUser } = require('./helpers/factory');
const { stubCreateOrder, stubOrderPayments, buildWebhook } = require('./helpers/razorpay');
const auctionCloser = require('../src/services/auctionCloser.service');
const auctionAdminService = require('../src/admin/services/auction.admin.service');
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

    // One order for the whole cart, each device at its own price.
    const orders = await Order.find({ 'items.auctionId': { $in: [a._id, b._id] } });
    expect(orders).toHaveLength(1);
    const [order] = orders;
    expect(order.orderNumber).toMatch(/^BD-\d{4}\/\d{2}\/\d{3,}$/);
    expect(res.body.data.orderNumber).toBe(order.orderNumber);
    expect(order.source).toBe('CART');
    expect(order.paidAt).toBeTruthy();
    expect(String(order.paymentId)).toBe(String(payment._id));
    expect(order.razorpayOrderId).toBe('order_cart_1');
    expect(order.amountPaise).toBe(2200000);
    expect(order.auctionId).toBeNull();
    const price = (id) => order.items.find((i) => String(i.auctionId) === String(id)).amountPaise;
    expect(price(a._id)).toBe(1000000);
    expect(price(b._id)).toBe(1200000);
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
    expect(res.body.data.dropped).toEqual([
      {
        auctionId: String(auction._id),
        reason: 'REASSIGNED',
        deviceName: 'Apple iPhone 13 128GB',
        photo: 'https://example.test/p.jpg',
        message: 'Apple iPhone 13 128GB is no longer available.',
      },
    ]);
  });

  it.each([
    ['before the sweep', false],
    ['after the sweep', true],
  ])('names the one expired device of four and totals the other three (%s)', async (_label, swept) => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const wins = [];
    for (const amount of [1000000, 1100000, 1200000, 1300000]) {
      // eslint-disable-next-line no-await-in-loop
      wins.push(await winAuction(seller.user._id, buyer.token, amount));
    }
    const expired = wins[1];
    await Auction.updateOne(
      { _id: expired._id },
      {
        paymentDueAt: new Date(Date.now() - 1000),
        'device.model': 'iPhone 14',
        'device.imei': '356789012345678',
      }
    );
    if (swept) await auctionCloser.expireUnpaid();
    const auctionIds = wins.map((w) => String(w._id));

    const preview = await asUser(buyer.token)
      .post('/api/v1/auctions/checkout/preview')
      .send({ auctionIds });
    stubCreateOrder('order_cart_expired');
    const checkout = await asUser(buyer.token)
      .post('/api/v1/auctions/checkout')
      .send({ auctionIds, shippingAddress: ADDRESS });

    expect(preview.status).toBe(200);
    expect(checkout.status).toBe(201);
    for (const { data } of [preview.body, checkout.body]) {
      expect(data.payable).toHaveLength(3);
      expect(data.totalPaise).toBe(3500000);
      expect(data.dropped).toHaveLength(1);
      expect(data.dropped[0]).toMatchObject({
        auctionId: String(expired._id),
        reason: 'EXPIRED',
        message: 'Apple iPhone 14 128GB is no longer available.',
      });
      expect(JSON.stringify(data.dropped)).not.toContain('356789012345678');
    }
    expect(checkout.body.data.amount).toBe(3500000);

    const payment = await Payment.findOne({ razorpayOrderId: 'order_cart_expired' });
    expect(payment.amountPaise).toBe(3500000);
    expect(payment.auctionIds.map(String)).not.toContain(String(expired._id));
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

  describe('10-minute hold while paying', () => {
    /** Five wins in one open checkout; the first has a runner-up, and its
     *  payment window runs out after checkout was opened. */
    const openCheckoutThenLapse = async (orderId) => {
      const seller = await createAuctionUser();
      const next = await createAuctionUser();
      const buyer = await createAuctionUser();

      const contested = await createLiveAuction(seller.user._id);
      await asUser(next.token).post(`/api/v1/auctions/${contested._id}/bids`).send({ amountPaise: 1000000 });
      await asUser(buyer.token).post(`/api/v1/auctions/${contested._id}/bids`).send({ amountPaise: 1050000 });
      await Auction.updateOne({ _id: contested._id }, { endAt: new Date(Date.now() - 1000) });
      await auctionCloser.closeAuction(contested._id);

      const ids = [String(contested._id)];
      for (let i = 0; i < 4; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        ids.push(String((await winAuction(seller.user._id, buyer.token))._id));
      }

      stubCreateOrder(orderId);
      const res = await asUser(buyer.token)
        .post('/api/v1/auctions/checkout')
        .send({ auctionIds: ids, shippingAddress: ADDRESS });
      expect(res.status).toBe(201);
      expect(res.body.data.payable).toHaveLength(5);

      await Auction.updateOne({ _id: contested._id }, { paymentDueAt: new Date(Date.now() - 1000) });
      return { buyer, next, ids, contestedId: contested._id, checkout: res.body.data };
    };

    it('holds for 10 minutes, survives the sweep, and sells every device on payment', async () => {
      const startedAt = Date.now();
      const { buyer, ids, contestedId, checkout } = await openCheckoutThenLapse('order_hold_paid');
      const holdMs = new Date(checkout.expiresAt).getTime() - startedAt;
      expect(holdMs).toBeGreaterThanOrEqual(10 * 60 * 1000);
      expect(holdMs).toBeLessThan(10 * 60 * 1000 + 10000);

      expect(await auctionCloser.expireUnpaid()).toBe(0);
      expect(String((await Auction.findById(contestedId)).winnerId)).toBe(String(buyer.user._id));

      const { body, signature } = buildWebhook('payment.captured', 'order_hold_paid', 'pay_hold_paid');
      await request(app)
        .post('/api/v1/wallet/webhook/razorpay')
        .set('x-razorpay-signature', signature)
        .set('Content-Type', 'application/json')
        .send(body);

      const sold = await Auction.countDocuments({ _id: { $in: ids }, status: AUCTION_STATUS.SOLD });
      expect(sold).toBe(5);
    });

    it('offers the device to the next bidder once the hold passes unpaid', async () => {
      const { next, contestedId } = await openCheckoutThenLapse('order_hold_unpaid');
      stubOrderPayments('order_hold_unpaid', [{ id: 'pay_x', status: 'failed' }]);
      await Auction.updateOne({ _id: contestedId }, { checkoutHoldUntil: new Date(Date.now() - 1000) });

      expect(await auctionCloser.expireUnpaid()).toBe(1);
      const passed = await Auction.findById(contestedId);
      expect(String(passed.winnerId)).toBe(String(next.user._id));
      expect(passed.salePricePaise).toBe(1000000);
      expect(passed.checkoutHoldUntil).toBeNull();
    });

    it('lets the buyer retry inside the hold without extending it', async () => {
      const { buyer, ids, contestedId } = await openCheckoutThenLapse('order_hold_first');
      const holdUntil = new Date(Date.now() + 3 * 60 * 1000);
      await Auction.updateOne({ _id: contestedId }, { checkoutHoldUntil: holdUntil });

      stubCreateOrder('order_hold_retry');
      const retry = await asUser(buyer.token)
        .post('/api/v1/auctions/checkout')
        .send({ auctionIds: ids, shippingAddress: ADDRESS });

      expect(retry.status).toBe(201);
      expect(retry.body.data.payable).toHaveLength(5);
      expect(retry.body.data.expiresAt).toBe(holdUntil.toISOString());
      expect((await Auction.findById(contestedId)).checkoutHoldUntil).toEqual(holdUntil);
    });

    it('stops an admin passing the device on mid-payment, leaving the deadline alone', async () => {
      const { buyer, next, contestedId } = await openCheckoutThenLapse('order_hold_admin');
      const { admin } = await createAdmin();
      const before = await Auction.findById(contestedId);

      await expect(auctionAdminService.passOrReopen(contestedId, admin._id)).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(
        auctionAdminService.passOrReopen(contestedId, admin._id, { bidderId: next.user._id })
      ).rejects.toMatchObject({ statusCode: 409 });

      const after = await Auction.findById(contestedId);
      expect(String(after.winnerId)).toBe(String(buyer.user._id));
      expect(after.paymentDueAt).toEqual(before.paymentDueAt);
    });
  });
});
