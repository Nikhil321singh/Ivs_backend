const mongoose = require('mongoose');
const { app, request, createAdmin } = require('./helpers/factory');
const Auction = require('../src/models/Auction.model');
const uploadService = require('../src/services/upload.service');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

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

const createDraft = async (token) => {
  const res = await asAdmin(token).post('/api/v1/admin/auctions').send(listingBody());
  expect(res.status).toBe(201);
  return res.body.data.auction.id;
};

describe('DELETE /admin/auctions/:auctionId (delete a draft)', () => {
  let deleteObject;

  beforeEach(() => {
    deleteObject = jest.spyOn(uploadService, 'deleteProfileImage').mockResolvedValue();
  });

  afterEach(() => {
    deleteObject.mockRestore();
  });

  it('deletes a draft and the stored photo objects behind it', async () => {
    const { token } = await createAdmin();
    const id = await createDraft(token);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(id);
    expect(await Auction.exists({ _id: id })).toBeNull();
    expect(deleteObject).toHaveBeenCalledWith('auctions/a.jpg');
    expect(deleteObject).toHaveBeenCalledWith('auctions/b.jpg');
  });

  it('still deletes the draft when a stored photo cannot be removed', async () => {
    deleteObject.mockRejectedValue(new Error('S3 down'));
    const { token } = await createAdmin();
    const id = await createDraft(token);

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(200);
    expect(await Auction.exists({ _id: id })).toBeNull();
  });

  it('refuses a listing that is no longer a draft (409) and leaves it in place', async () => {
    const { token } = await createAdmin();
    const id = await createDraft(token);
    await Auction.updateOne({ _id: id }, { $set: { status: AUCTION_STATUS.LIVE } });

    const res = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(409);
    expect(await Auction.exists({ _id: id })).not.toBeNull();
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('404s for a listing that does not exist (or was already deleted)', async () => {
    const { token } = await createAdmin();
    const id = await createDraft(token);
    await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);

    const again = await asAdmin(token).delete(`/api/v1/admin/auctions/${id}`);
    const unknown = await asAdmin(token).delete(`/api/v1/admin/auctions/${new mongoose.Types.ObjectId()}`);

    expect(again.status).toBe(404);
    expect(unknown.status).toBe(404);
  });

  it('requires an admin', async () => {
    const { token } = await createAdmin();
    const id = await createDraft(token);

    const res = await request(app).delete(`/api/v1/admin/auctions/${id}`);

    expect(res.status).toBe(401);
    expect(await Auction.exists({ _id: id })).not.toBeNull();
  });
});
