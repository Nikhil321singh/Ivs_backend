const mongoose = require('mongoose');
const {
  app,
  request,
  createAdmin,
  createAuctionUser,
  createUser,
  createLiveAuction,
} = require('./helpers/factory');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const asAdmin = (token) => ({
  get: (p) => request(app).get(p).set('Authorization', `Bearer ${token}`),
  post: (p) => request(app).post(p).set('Authorization', `Bearer ${token}`),
});

/** A PAYMENT_PENDING auction a winner still owes money on. */
const pendingWin = (sellerId, winnerId) =>
  createLiveAuction(sellerId, {
    status: AUCTION_STATUS.PAYMENT_PENDING,
    sellerType: 'PLATFORM',
    winnerId,
    winningBidId: new mongoose.Types.ObjectId(),
    salePricePaise: 2325000,
    currentBidPaise: 2325000,
    paymentDueAt: new Date(Date.now() + 60 * 60 * 1000),
  });

describe('admin NEFT settlement (maker-checker)', () => {
  it('records then approves an auction-win settlement — the auction sells', async () => {
    const maker = await createAdmin();
    const checker = await createAdmin();
    const seller = await createAuctionUser();
    const buyer = await createUser();
    const auction = await pendingWin(seller.user._id, buyer.user._id);

    const recorded = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({ auctionId: auction._id.toString(), kind: 'AUCTION_WIN', bankRef: 'NEFTWIN123' });
    expect(recorded.status).toBe(201);
    const id = recorded.body.data.settlement.id;
    expect(recorded.body.data.settlement.status).toBe('PENDING');
    expect(recorded.body.data.settlement.amountPaise).toBe(2325000);

    const approved = await asAdmin(checker.token).post(`/api/v1/admin/neft-settlements/${id}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body.data.settlement.status).toBe('APPROVED');

    expect((await Auction.findById(auction._id)).status).toBe(AUCTION_STATUS.SOLD);
    const order = await Order.findOne({ auctionId: auction._id });
    expect(order).toBeTruthy();
    expect(order.paidAt).toBeTruthy();
    const payment = await Payment.findById(order.paymentId);
    expect(payment.status).toBe('PAID');
    expect(payment.razorpayPaymentId).toBe('NEFTWIN123');
  });

  it('records then approves a BUY_NOW settlement on a SCHEDULED listing', async () => {
    const maker = await createAdmin();
    const checker = await createAdmin();
    const seller = await createAuctionUser();
    const buyer = await createUser();
    const auction = await createLiveAuction(seller.user._id, {
      status: AUCTION_STATUS.SCHEDULED,
      sellerType: 'PLATFORM',
      buyNowPricePaise: 5000000,
    });

    const recorded = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({
        auctionId: auction._id.toString(),
        kind: 'BUY_NOW',
        bankRef: 'IMPSBUY999',
        method: 'IMPS',
        buyerMobile: buyer.user.mobile,
      });
    expect(recorded.status).toBe(201);

    const approved = await asAdmin(checker.token).post(
      `/api/v1/admin/neft-settlements/${recorded.body.data.settlement.id}/approve`
    );
    expect(approved.status).toBe(200);

    const sold = await Auction.findById(auction._id);
    expect(sold.status).toBe(AUCTION_STATUS.SOLD);
    expect(String(sold.winnerId)).toBe(String(buyer.user._id));
    expect(sold.salePricePaise).toBe(5000000);
  });

  it('records then approves a BUY_NOW settlement on a DRAFT listing', async () => {
    const maker = await createAdmin();
    const checker = await createAdmin();
    const seller = await createAuctionUser();
    const buyer = await createUser();
    const auction = await createLiveAuction(seller.user._id, {
      status: AUCTION_STATUS.DRAFT,
      sellerType: 'PLATFORM',
      buyNowPricePaise: 4000000,
    });

    const recorded = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({
        auctionId: auction._id.toString(),
        kind: 'BUY_NOW',
        bankRef: 'DRAFTBUY1',
        buyerMobile: buyer.user.mobile,
      });
    expect(recorded.status).toBe(201);

    const approved = await asAdmin(checker.token).post(
      `/api/v1/admin/neft-settlements/${recorded.body.data.settlement.id}/approve`
    );
    expect(approved.status).toBe(200);
    expect((await Auction.findById(auction._id)).status).toBe(AUCTION_STATUS.SOLD);
  });

  it('lets the same admin approve the settlement they recorded', async () => {
    const maker = await createAdmin();
    const seller = await createAuctionUser();
    const buyer = await createUser();
    const auction = await pendingWin(seller.user._id, buyer.user._id);

    const recorded = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({ auctionId: auction._id.toString(), kind: 'AUCTION_WIN', bankRef: 'SELF1' });

    const res = await asAdmin(maker.token).post(
      `/api/v1/admin/neft-settlements/${recorded.body.data.settlement.id}/approve`
    );
    expect(res.status).toBe(200);
    expect(res.body.data.settlement.status).toBe('APPROVED');
    expect((await Auction.findById(auction._id)).status).toBe(AUCTION_STATUS.SOLD);
  });

  it('rejects a settlement without touching the auction', async () => {
    const maker = await createAdmin();
    const checker = await createAdmin();
    const seller = await createAuctionUser();
    const buyer = await createUser();
    const auction = await pendingWin(seller.user._id, buyer.user._id);

    const recorded = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({ auctionId: auction._id.toString(), kind: 'AUCTION_WIN', bankRef: 'REJ1' });

    const res = await asAdmin(checker.token)
      .post(`/api/v1/admin/neft-settlements/${recorded.body.data.settlement.id}/reject`)
      .send({ reason: 'Bank reference not found.' });
    expect(res.status).toBe(200);
    expect(res.body.data.settlement.status).toBe('REJECTED');

    expect((await Auction.findById(auction._id)).status).toBe(AUCTION_STATUS.PAYMENT_PENDING);
    expect(await Order.findOne({ auctionId: auction._id })).toBeNull();
  });

  it('refuses to record against an auction that already has a settlement', async () => {
    const maker = await createAdmin();
    const seller = await createAuctionUser();
    const buyer = await createUser();
    const auction = await pendingWin(seller.user._id, buyer.user._id);

    const first = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({ auctionId: auction._id.toString(), kind: 'AUCTION_WIN', bankRef: 'DUP1' });
    expect(first.status).toBe(201);

    const second = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({ auctionId: auction._id.toString(), kind: 'AUCTION_WIN', bankRef: 'DUP2' });
    expect(second.status).toBe(409);
  });

  it('shows the settled payment on the payments statement as BANK_IMPS', async () => {
    const maker = await createAdmin();
    const checker = await createAdmin();
    const seller = await createAuctionUser();
    const buyer = await createUser();
    const auction = await pendingWin(seller.user._id, buyer.user._id);

    const recorded = await asAdmin(maker.token)
      .post('/api/v1/admin/neft-settlements')
      .send({ auctionId: auction._id.toString(), kind: 'AUCTION_WIN', bankRef: 'STMT123' });
    await asAdmin(checker.token).post(
      `/api/v1/admin/neft-settlements/${recorded.body.data.settlement.id}/approve`
    );

    const stmt = await asAdmin(checker.token).get('/api/v1/admin/payments?method=BANK_IMPS');
    expect(stmt.status).toBe(200);
    const refs = stmt.body.data.items.map((i) => i.razorpayPaymentId);
    expect(refs).toContain('STMT123');
  });
});
