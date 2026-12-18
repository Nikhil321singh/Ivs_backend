const mongoose = require('mongoose');
const { app, request, createAdmin, createUser } = require('./helpers/factory');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Payment = require('../src/models/Payment.model');
const Order = require('../src/models/Order.model');
const uploadService = require('../src/services/upload.service');
const { AUCTION_STATUS, BID_STATUS, ORDER_SOURCE } = require('../src/constants/auctionEnums');
const { PAYMENT_STATUS } = require('../src/constants/walletEnums');
const { PAYMENT_PURPOSE } = require('../src/constants/entitlementEnums');

const asAdmin = (token) => ({
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  delete: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});

const listingBody = (overrides = {}) => ({
  device: { brand: 'Apple', model: 'iPhone 14', storageGb: 128 },
  condition: 'A',
  photos: [
    { url: 'https://example.test/a.jpg', publicId: 'auctions/a.jpg' },
    { url: 'https://example.test/b.jpg', publicId: 'auctions/b.jpg' },
  ],
  startPricePaise: 1500000,
  bidIncrementPaise: 50000,
  startAt: new Date(Date.now() + 60 * 1000).toISOString(),
  endAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
  ...overrides,
});

const createListing = async (token, status = AUCTION_STATUS.DRAFT) => {
  const res = await asAdmin(token).post('/api/v1/admin/auctions').send(listingBody());
  expect(res.status).toBe(201);
  const id = res.body.data.auction.id;
  if (status !== AUCTION_STATUS.DRAFT) await Auction.updateOne({ _id: id }, { $set: { status } });
  return id;
};

const addBid = (auctionId, bidderId, status = BID_STATUS.LOST) =>
  Bid.create({ auctionId, bidderId, amountPaise: 1600000, status });

const addPayment = (auctionId, userId, status) =>
  Payment.create({
    userId,
    auctionId,
    razorpayOrderId: `order_test_${new mongoose.Types.ObjectId()}`,
    amountPaise: 1600000,
    purpose: PAYMENT_PURPOSE.AUCTION,
    status,
  });

const addOrder = async (auctionId, buyerId, { paid = false } = {}) => {
  const auction = await Auction.findById(auctionId);
  return Order.create({
    auctionId,
    buyerId,
    sellerId: auction.sellerId,
    sellerType: auction.sellerType,
    source: ORDER_SOURCE.AUCTION_WIN,
    amountPaise: 1600000,
    paidAt: paid ? new Date() : null,
  });
};

describe('DELETE /admin/auctions/:auctionId (delete a listing)', () => {
  let deleteObject;

  beforeEach(() => {
    deleteObject = jest.spyOn(uploadService, 'deleteProfileImage').mockResolvedValue();
  });

  afterEach(() => {
    deleteObject.mockRestore();
  });

  it('deletes a draft and the stored photo objects behind it', async () => {
    const { token } = await createAdmin();
    const id = await createListing(token);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id, status: AUCTION_STATUS.DRAFT });
    expect(await Auction.exists({ _id: id })).toBeNull();
    expect(deleteObject).toHaveBeenCalledWith('auctions/a.jpg');
    expect(deleteObject).toHaveBeenCalledWith('auctions/b.jpg');
  });

  it.each([
    AUCTION_STATUS.SCHEDULED,
    AUCTION_STATUS.ENDED_NO_BIDS,
    AUCTION_STATUS.PAYMENT_EXPIRED,
    AUCTION_STATUS.CANCELLED,
  ])('deletes a %s listing with its bids and unpaid orders, keeping payment records', async (status) => {
    const { token } = await createAdmin();
    const { user: buyer } = await createUser();
    const id = await createListing(token, status);
    await addBid(id, buyer._id, BID_STATUS.EXPIRED);
    await addBid(id, buyer._id, BID_STATUS.LOST);
    await addOrder(id, buyer._id, { paid: false });
    const abandoned = await addPayment(id, buyer._id, PAYMENT_STATUS.CREATED);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status, bidsDeleted: 2, ordersDeleted: 1 });
    expect(await Auction.exists({ _id: id })).toBeNull();
    expect(await Bid.countDocuments({ auctionId: id })).toBe(0);
    expect(await Order.countDocuments({ auctionId: id })).toBe(0);
    // The Razorpay order record stays.
    expect(await Payment.exists({ _id: abandoned._id })).not.toBeNull();
  });

  it.each([
    AUCTION_STATUS.SOLD,
    AUCTION_STATUS.LIVE,
    AUCTION_STATUS.BUY_NOW_RESERVED,
    AUCTION_STATUS.PAYMENT_PENDING,
  ])('refuses a %s listing (409) and leaves everything in place', async (status) => {
    const { token } = await createAdmin();
    const { user: buyer } = await createUser();
    const id = await createListing(token, status);
    await addBid(id, buyer._id, BID_STATUS.HIGHEST);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(409);
    expect(await Auction.exists({ _id: id })).not.toBeNull();
    expect(await Bid.countDocuments({ auctionId: id })).toBe(1);
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('refuses an otherwise deletable listing that has a PAID payment', async () => {
    const { token } = await createAdmin();
    const { user: buyer } = await createUser();
    const id = await createListing(token, AUCTION_STATUS.PAYMENT_EXPIRED);
    await addPayment(id, buyer._id, PAYMENT_STATUS.PAID);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/payment/i);
    expect(await Auction.exists({ _id: id })).not.toBeNull();
  });

  it('refuses an otherwise deletable listing that has a paid order', async () => {
    const { token } = await createAdmin();
    const { user: buyer } = await createUser();
    const id = await createListing(token, AUCTION_STATUS.CANCELLED);
    await addOrder(id, buyer._id, { paid: true });

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(409);
    expect(await Auction.exists({ _id: id })).not.toBeNull();
    expect(await Order.countDocuments({ auctionId: id })).toBe(1);
  });

  it('still deletes when a stored photo cannot be removed', async () => {
    deleteObject.mockRejectedValue(new Error('S3 down'));
    const { token } = await createAdmin();
    const id = await createListing(token);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(200);
    expect(await Auction.exists({ _id: id })).toBeNull();
  });

  it('404s for a listing that does not exist (or was already deleted)', async () => {
    const { token } = await createAdmin();
    const id = await createListing(token);
    await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    const again = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);
    const unknown = await asAdmin(token).delete(`/api/v1/admin/auctions/${new mongoose.Types.ObjectId()}`);

    expect(again.status).toBe(404);
    expect(unknown.status).toBe(404);
  });

  it('requires an admin', async () => {
    const { token } = await createAdmin();
    const id = await createListing(token);

    const res = await request(app).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(401);
    expect(await Auction.exists({ _id: id })).not.toBeNull();
  });
});

describe('DELETE /admin/auctions/:auctionId?live=true ("Delete bid" on a live listing)', () => {
  let deleteObject;

  beforeEach(() => {
    deleteObject = jest.spyOn(uploadService, 'deleteProfileImage').mockResolvedValue();
  });

  afterEach(() => {
    deleteObject.mockRestore();
  });

  it('deletes a LIVE auction with its bids', async () => {
    const { token } = await createAdmin();
    const { user: buyer } = await createUser();
    const id = await createListing(token, AUCTION_STATUS.LIVE);
    await addBid(id, buyer._id, BID_STATUS.HIGHEST);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}?live=true`);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id, status: AUCTION_STATUS.LIVE, bidsDeleted: 1 });
    expect(await Auction.exists({ _id: id })).toBeNull();
    expect(await Bid.countDocuments({ auctionId: id })).toBe(0);
  });

  it.each([AUCTION_STATUS.SOLD, AUCTION_STATUS.BUY_NOW_RESERVED, AUCTION_STATUS.PAYMENT_PENDING])(
    'still refuses a %s listing',
    async (status) => {
      const { token } = await createAdmin();
      const id = await createListing(token, status);

      const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}?live=true`);

      expect(res.status).toBe(409);
      expect(await Auction.exists({ _id: id })).not.toBeNull();
    }
  );

  it('refuses a LIVE auction that has a PAID payment', async () => {
    const { token } = await createAdmin();
    const { user: buyer } = await createUser();
    const id = await createListing(token, AUCTION_STATUS.LIVE);
    await addPayment(id, buyer._id, PAYMENT_STATUS.PAID);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}?live=true`);

    expect(res.status).toBe(409);
    expect(await Auction.exists({ _id: id })).not.toBeNull();
  });
});

describe('Remarks and manual battery health on a listing', () => {
  const patch = (token, id, body) =>
    request(app).patch(`/api/v1/admin/auctions/${id}`).set('Authorization', `Bearer ${token}`).send(body);

  it('saves remarks and a typed battery health, and returns them', async () => {
    const { token } = await createAdmin();
    const id = await createListing(token);

    const res = await patch(token, id, { conditionNotes: 'Small scratch on frame', manualBatteryHealthPercent: 87 });

    expect(res.status).toBe(200);
    expect(res.body.data.auction).toMatchObject({
      conditionNotes: 'Small scratch on frame',
      manualBatteryHealthPercent: 87,
    });
  });

  it.each([0, 101, 'abc', 50.5])('rejects battery health %p', async (value) => {
    const { token } = await createAdmin();
    const id = await createListing(token);

    const res = await patch(token, id, { manualBatteryHealthPercent: value });

    expect(res.status).toBe(422);
    expect((await Auction.findById(id)).manualBatteryHealthPercent).toBeNull();
  });

  it('drops the typed battery health once a report is attached', async () => {
    const { token } = await createAdmin();
    const id = await createListing(token);
    await patch(token, id, { manualBatteryHealthPercent: 87 });

    const res = await patch(token, id, {
      diagnosisReport: { grade: 'A', imei: '350000000000011', battery: { healthPercent: 91 } },
    });

    expect(res.status).toBe(200);
    expect(res.body.data.auction.manualBatteryHealthPercent).toBeNull();
  });
});
