const mongoose = require('mongoose');
const { app, request, createUser, createAuctionUser, createLiveAuction, asUser, balanceOf } = require('./helpers/factory');
const { stubCreateOrder, stubOrderPayments, stubOrderPaymentsDown, buildWebhook } = require('./helpers/razorpay');
const settings = require('../src/services/settings.service');
const walletService = require('../src/services/wallet.service');
const auctionCloser = require('../src/services/auctionCloser.service');
const reconciler = require('../src/services/paymentReconciler.service');
const razorpay = require('../src/services/providers/razorpayProvider');
const Auction = require('../src/models/Auction.model');
const Payment = require('../src/models/Payment.model');
const VendorPayment = require('../src/models/VendorPayment.model');
const vendorLicenceService = require('../src/services/vendorLicence.service');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const ADDRESS = {
  name: 'Priya Sharma', phone: '9876543210', line1: '12 MG Road',
  city: 'Pune', state: 'Maharashtra', pincode: '411001',
};
const captured = (id) => [{ id: `${id}_no`, status: 'failed' }, { id, status: 'captured' }];
const past = () => new Date(Date.now() - 1000);

beforeEach(() => settings.update({ billingMode: 'WALLET' }));
afterEach(() => jest.restoreAllMocks());

const topup = async (orderId) => {
  const { user, token } = await createUser();
  stubCreateOrder(orderId);
  await asUser(token).post('/api/v1/wallet/topup/order').send({ amount: 100 });
  return { user, token };
};
const webhook = (event, orderId, payId) => {
  const { body, signature } = buildWebhook(event, orderId, payId);
  return request(app).post('/api/v1/wallet/webhook/razorpay')
    .set('x-razorpay-signature', signature).set('Content-Type', 'application/json').send(body);
};
const status = (token, orderId) => asUser(token).get(`/api/v1/wallet/payments/${orderId}/status`);

describe('payment status endpoint', () => {
  it('saves and credits a payment nobody told us about, exactly once', async () => {
    const { user, token } = await topup('order_st1');
    stubOrderPayments('order_st1', captured('pay_st1'));

    const first = await status(token, 'order_st1');
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ paid: true, status: 'PAID', balance: 100 });
    await status(token, 'order_st1');
    await webhook('payment.captured', 'order_st1', 'pay_st1');
    await reconciler.run();
    expect(await balanceOf(user._id)).toBe(100);
  });

  it('says not paid when Razorpay has no captured payment, or cannot be reached', async () => {
    const { user, token } = await topup('order_st2');
    stubOrderPaymentsDown('order_st2');
    const down = await status(token, 'order_st2');
    expect(down.status).toBe(200);
    expect(down.body.data.paid).toBe(false);

    stubOrderPayments('order_st2', [{ id: 'p', status: 'failed' }, { id: 'q', status: 'authorized' }]);
    expect((await status(token, 'order_st2')).body.data.paid).toBe(false);
    expect(await balanceOf(user._id)).toBe(0);
  });

  it("does not reveal another user's order", async () => {
    await topup('order_st3');
    const other = await createUser();
    expect((await status(other.token, 'order_st3')).status).toBe(404);
  });
});

describe('background reconcile', () => {
  it('recovers a payment when the app was closed', async () => {
    const { user } = await topup('order_bg1');
    stubOrderPayments('order_bg1', captured('pay_bg1'));
    expect(await reconciler.run()).toBe(1);
    expect(await balanceOf(user._id)).toBe(100);
  });

  it('credits a top-up that was marked PAID but never credited', async () => {
    const { user } = await topup('order_bg2');
    const spy = jest.spyOn(walletService, 'credit').mockRejectedValueOnce(new Error('db down'));
    await webhook('payment.captured', 'order_bg2', 'pay_bg2');
    expect(spy).toHaveBeenCalled();
    expect(await balanceOf(user._id)).toBe(0);
    expect((await Payment.findOne({ razorpayOrderId: 'order_bg2' })).status).toBe('PAID');

    await Payment.collection.updateOne({ razorpayOrderId: 'order_bg2' }, { $set: { updatedAt: new Date(Date.now() - 120000) } });
    await reconciler.run();
    await reconciler.run();
    expect(await balanceOf(user._id)).toBe(100);
  });

  it('recovers a vendor licence payment that first failed', async () => {
    const credit = jest.spyOn(vendorLicenceService, 'credit').mockResolvedValue({});
    await VendorPayment.create({
      vendorId: new mongoose.Types.ObjectId(), razorpayOrderId: 'order_v1', amountPaise: 1000, licences: 5, status: 'FAILED',
    });
    stubOrderPayments('order_v1', captured('pay_v1'));
    expect(await reconciler.run()).toBe(1);
    await reconciler.run();
    expect(credit).toHaveBeenCalledTimes(1);
  });
});

it('credits when a failed attempt is followed by a successful one', async () => {
  const { user } = await topup('order_retry');
  await webhook('payment.failed', 'order_retry', 'pay_1');
  await webhook('payment.captured', 'order_retry', 'pay_2');
  const payment = await Payment.findOne({ razorpayOrderId: 'order_retry' });
  expect(payment).toMatchObject({ status: 'PAID', razorpayPaymentId: 'pay_2' });
  expect(await balanceOf(user._id)).toBe(100);
});

describe('auctions', () => {
  const lapsedCart = async (orderId) => {
    const seller = await createAuctionUser();
    const next = await createAuctionUser();
    const buyer = await createAuctionUser();
    const { _id } = await createLiveAuction(seller.user._id);
    await asUser(next.token).post(`/api/v1/auctions/${_id}/bids`).send({ amountPaise: 1000000 });
    await asUser(buyer.token).post(`/api/v1/auctions/${_id}/bids`).send({ amountPaise: 1050000 });
    await Auction.updateOne({ _id }, { endAt: past() });
    await auctionCloser.closeAuction(_id);
    stubCreateOrder(orderId);
    const res = await asUser(buyer.token).post('/api/v1/auctions/checkout')
      .send({ auctionIds: [String(_id)], shippingAddress: ADDRESS });
    expect(res.status).toBe(201);
    await Auction.updateOne({ _id }, { paymentDueAt: past(), checkoutHoldUntil: past() });
    return { _id, buyer, next };
  };

  it('asks Razorpay before giving the device to the next bidder', async () => {
    const { _id, buyer } = await lapsedCart('order_a1');
    stubOrderPayments('order_a1', captured('pay_a1'));
    await auctionCloser.expireUnpaid();
    const auction = await Auction.findById(_id);
    expect(auction.status).toBe(AUCTION_STATUS.SOLD);
    expect(String(auction.winnerId)).toBe(String(buyer.user._id));
  });

  it('waits while Razorpay is unreachable, then passes it on once unpaid is confirmed', async () => {
    const { _id, buyer, next } = await lapsedCart('order_a2');
    stubOrderPaymentsDown('order_a2');
    await auctionCloser.expireUnpaid();
    expect(String((await Auction.findById(_id)).winnerId)).toBe(String(buyer.user._id));

    stubOrderPayments('order_a2', []);
    await auctionCloser.expireUnpaid();
    expect(String((await Auction.findById(_id)).winnerId)).toBe(String(next.user._id));
  });

  it('never refunds a completed Buy Now because it was confirmed again', async () => {
    const seller = await createAuctionUser();
    const buyer = await createAuctionUser();
    const { _id } = await createLiveAuction(seller.user._id, { buyNowPricePaise: 2000000 });
    stubCreateOrder('order_bn');
    const res = await asUser(buyer.token).post(`/api/v1/auctions/${_id}/buy-now`).send({ shippingAddress: ADDRESS });
    expect(res.status).toBe(201);
    const refund = jest.spyOn(razorpay, 'refund').mockResolvedValue({ id: 'r' });

    await webhook('payment.captured', 'order_bn', 'pay_bn');
    // As a row saved before fulfilledAt existed would look.
    await Payment.updateOne({ razorpayOrderId: 'order_bn' }, { fulfilledAt: null });
    await webhook('payment.captured', 'order_bn', 'pay_bn');

    expect(refund).not.toHaveBeenCalled();
    expect((await Auction.findById(_id)).status).toBe(AUCTION_STATUS.SOLD);
    expect((await Payment.findOne({ razorpayOrderId: 'order_bn' })).status).toBe('PAID');
  });
});
