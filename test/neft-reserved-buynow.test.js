const {
  app,
  request,
  createAdmin,
  createAuctionUser,
  createUser,
  createLiveAuction,
} = require('./helpers/factory');
const { stubOrderPayments } = require('./helpers/razorpay');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const auctionCloser = require('../src/services/auctionCloser.service');
const { AUCTION_STATUS, BID_STATUS, ORDER_SOURCE } = require('../src/constants/auctionEnums');
const { PAYMENT_STATUS } = require('../src/constants/walletEnums');
const { PAYMENT_PURPOSE } = require('../src/constants/entitlementEnums');

const asAdmin = (token) => ({
  get: (p) => request(app).get(p).set('Authorization', `Bearer ${token}`),
  post: (p) => request(app).post(p).set('Authorization', `Bearer ${token}`),
});

const ADDRESS = {
  name: 'Reserved Buyer',
  phone: '9876500000',
  line1: '12 Test Street',
  city: 'Gurugram',
  state: 'Haryana',
  pincode: '122001',
};

/**
 * The state a Buy Now click leaves behind: the auction reserved for the buyer
 * for 10 minutes, their unpaid order (with address) and an open Razorpay
 * checkout. An earlier bidder's bid is still HIGHEST.
 */
const reservedBuyNow = async () => {
  const seller = await createAuctionUser();
  const { user: buyer } = await createUser();
  const { user: bidder } = await createUser();
  const auction = await createLiveAuction(seller.user._id, {
    status: AUCTION_STATUS.BUY_NOW_RESERVED,
    sellerType: 'PLATFORM',
    buyNowPricePaise: 4000000,
    salePricePaise: 4000000,
    currentBidPaise: 1500000,
    winnerId: buyer._id,
    paymentDueAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  await Bid.create({ auctionId: auction._id, bidderId: bidder._id, amountPaise: 1500000, status: BID_STATUS.HIGHEST });
  const order = await Order.create({
    auctionId: auction._id,
    buyerId: buyer._id,
    sellerId: auction.sellerId,
    sellerType: auction.sellerType,
    source: ORDER_SOURCE.BUY_NOW,
    amountPaise: 4000000,
    shippingAddress: ADDRESS,
  });
  await Payment.create({
    userId: buyer._id,
    auctionId: auction._id,
    razorpayOrderId: `order_rsv_${String(auction._id).slice(-6)}`,
    amountPaise: 4000000,
    purpose: PAYMENT_PURPOSE.AUCTION,
    status: PAYMENT_STATUS.CREATED,
    notes: { source: ORDER_SOURCE.BUY_NOW },
  });
  return { auction, buyer, bidder, order };
};

const recordNeft = (token, auctionId, extra = {}) =>
  asAdmin(token)
    .post('/api/v1/admin/neft-settlements')
    .send({ auctionId: String(auctionId), kind: 'BUY_NOW', bankRef: 'NEFTRSV001', ...extra });

describe('reserved Buy Now: admin list + NEFT settlement', () => {
  it('lists reserved devices with buyer, order address and Razorpay checkout', async () => {
    const { token } = await createAdmin();
    const { auction, buyer } = await reservedBuyNow();
    await createLiveAuction((await createAuctionUser()).user._id); // a LIVE one, not listed

    const res = await asAdmin(token).get('/api/v1/admin/auctions/reserved-buy-now');

    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(1);
    const [item] = res.body.data.items;
    expect(item.id).toBe(String(auction._id));
    expect(item.pricePaise).toBe(4000000);
    expect(item.buyer.mobile).toBe(buyer.mobile);
    expect(item.order.shippingAddress.city).toBe('Gurugram');
    expect(item.razorpay.status).toBe('CREATED');
    expect(item.neft).toBeNull();
    expect(item.heldForNeft).toBe(false);
  });

  it('records NEFT for the reserving buyer without a mobile, and holds the reservation', async () => {
    const { token } = await createAdmin();
    const { auction, buyer } = await reservedBuyNow();

    const res = await recordNeft(token, auction._id);

    expect(res.status).toBe(201);
    expect(res.body.data.settlement.status).toBe('PENDING');
    expect(String(res.body.data.settlement.buyerId)).toBe(String(buyer._id));
    expect(res.body.data.settlement.amountPaise).toBe(4000000);

    // Held: no deadline, so even a sweep well past the 10 minutes leaves it reserved.
    const held = await Auction.findById(auction._id);
    expect(held.paymentDueAt).toBeNull();
    await auctionCloser.sweep();
    expect((await Auction.findById(auction._id)).status).toBe(AUCTION_STATUS.BUY_NOW_RESERVED);

    const list = await asAdmin(token).get('/api/v1/admin/auctions/reserved-buy-now');
    expect(list.body.data.items[0].heldForNeft).toBe(true);
    expect(list.body.data.items[0].neft.bankRef).toBe('NEFTRSV001');
  });

  it('approval sells the device, marks the click’s order paid and the other bids LOST', async () => {
    const maker = await createAdmin();
    const checker = await createAdmin();
    const { auction, buyer, order } = await reservedBuyNow();
    const recorded = await recordNeft(maker.token, auction._id);

    const approved = await asAdmin(checker.token).post(
      `/api/v1/admin/neft-settlements/${recorded.body.data.settlement.id}/approve`
    );

    expect(approved.status).toBe(200);
    const sold = await Auction.findById(auction._id);
    expect(sold.status).toBe(AUCTION_STATUS.SOLD);
    expect(String(sold.winnerId)).toBe(String(buyer._id));
    expect(sold.salePricePaise).toBe(4000000);

    // The same order (with its address) is now paid — no second order.
    const orders = await Order.find({ auctionId: auction._id });
    expect(orders).toHaveLength(1);
    expect(String(orders[0]._id)).toBe(String(order._id));
    expect(orders[0].paidAt).toBeTruthy();
    expect(orders[0].shippingAddress.city).toBe('Gurugram');
    const paid = await Payment.findById(orders[0].paymentId);
    expect(paid.status).toBe('PAID');
    expect(paid.razorpayPaymentId).toBe('NEFTRSV001');

    expect((await Bid.findOne({ auctionId: auction._id })).status).toBe(BID_STATUS.LOST);

    const list = await asAdmin(maker.token).get('/api/v1/admin/auctions/reserved-buy-now');
    expect(list.body.data.total).toBe(0);
  });

  it('rejection releases the hold: the next sweep puts the device back on sale', async () => {
    const maker = await createAdmin();
    const { auction } = await reservedBuyNow();
    const recorded = await recordNeft(maker.token, auction._id);

    const rejected = await asAdmin(maker.token)
      .post(`/api/v1/admin/neft-settlements/${recorded.body.data.settlement.id}/reject`)
      .send({ reason: 'No such transfer in the bank statement' });
    expect(rejected.status).toBe(200);

    // The sweep asks Razorpay before letting the reservation go.
    const open = await Payment.findOne({ auctionId: auction._id, razorpayOrderId: /^order_/ });
    stubOrderPayments(open.razorpayOrderId, []);
    await auctionCloser.sweep();
    const back = await Auction.findById(auction._id);
    expect(back.status).toBe(AUCTION_STATUS.LIVE);
    expect(back.winnerId).toBeNull();
    expect(await Payment.countDocuments({ auctionId: auction._id, status: 'PAID' })).toBe(0);
  });

  it('refuses a reserved device whose Razorpay payment already completed', async () => {
    const { token } = await createAdmin();
    const { auction } = await reservedBuyNow();
    await Payment.updateOne({ auctionId: auction._id }, { $set: { status: PAYMENT_STATUS.PAID } });

    const res = await recordNeft(token, auction._id);

    expect(res.status).toBe(409);
    expect((await Auction.findById(auction._id)).paymentDueAt).not.toBeNull();
  });

  it('refuses a second NEFT record for the same reservation', async () => {
    const { token } = await createAdmin();
    const { auction } = await reservedBuyNow();
    await recordNeft(token, auction._id);

    const again = await recordNeft(token, auction._id, { bankRef: 'NEFTRSV002' });

    expect(again.status).toBe(409);
  });

  it('still requires a buyer mobile for an off-platform BUY_NOW on a SCHEDULED listing', async () => {
    const { token } = await createAdmin();
    const seller = await createAuctionUser();
    const auction = await createLiveAuction(seller.user._id, {
      status: AUCTION_STATUS.SCHEDULED,
      sellerType: 'PLATFORM',
      buyNowPricePaise: 5000000,
    });

    const res = await recordNeft(token, auction._id);

    expect(res.status).toBe(400);
  });
});
