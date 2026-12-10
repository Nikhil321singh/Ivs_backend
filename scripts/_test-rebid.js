/* Local test for the admin "Rebid" action. Run against the TEST DB AFTER seeding:
 *   MONGODB_URI=<test> node scripts/_seed-harsh-states.js
 *   MONGODB_URI=<test> node scripts/_test-rebid.js
 * Exercises the real auctionAdminService.rebid against the seeded states and
 * asserts the archive/clear/guard behaviour. Mutates the test DB only. */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Payment = require('../src/models/Payment.model');
const admin = require('../src/admin/services/auction.admin.service');

const ADMIN = new mongoose.Types.ObjectId();
const byImei = (imei) => Auction.findOne({ 'device.imei': imei }).lean();

const expectConflict = async (fn, msgPart) => {
  try { await fn(); assert.fail('expected a 409 ApiError, got success'); }
  catch (e) {
    assert(e.statusCode === 409 || /409|cannot|attached/i.test(e.message), `expected 409, got: ${e.message}`);
    if (msgPart) assert(new RegExp(msgPart, 'i').test(e.message), `expected "${msgPart}" in "${e.message}"`);
  }
};

(async () => {
  await connectDB();
  assert(mongoose.connection.name === 'test', `refusing: connected to "${mongoose.connection.name}", not the test db`);
  let pass = 0;

  // 1) PAYMENT_EXPIRED with one bid -> DRAFT, that bid archived, bids cleared.
  {
    const a = await byImei('900900000003');
    assert(a && a.status === 'PAYMENT_EXPIRED', 'seed 03 should be PAYMENT_EXPIRED — re-run the seed');
    const before = await Bid.countDocuments({ auctionId: a._id });
    await admin.rebid(a._id, ADMIN);
    const after = await Auction.findById(a._id).lean();
    const remaining = await Bid.countDocuments({ auctionId: a._id });
    assert.strictEqual(after.status, 'DRAFT');
    assert.strictEqual(after.winnerId, null);
    assert.strictEqual(after.currentBidId, null);
    assert.strictEqual(after.bidCount, 0);
    assert.strictEqual(remaining, 0, 'live bids must be deleted');
    assert.strictEqual((after.bidRounds || []).length, 1, 'one round archived');
    assert.strictEqual(after.bidRounds[0].bids.length, before, 'all bids snapshotted');
    assert.strictEqual(after.bidRounds[0].outcome, 'PAYMENT_EXPIRED');
    console.log(`PASS expired->draft: ${before} bid(s) archived, live bids cleared`); pass++;
  }

  // 2) ENDED_NO_BIDS (no bids) -> DRAFT, round archived with empty bids.
  {
    const a = await byImei('900900000006');
    assert(a && a.status === 'ENDED_NO_BIDS', 'seed 06 should be ENDED_NO_BIDS');
    await admin.rebid(a._id, ADMIN);
    const after = await Auction.findById(a._id).lean();
    assert.strictEqual(after.status, 'DRAFT');
    assert.strictEqual((after.bidRounds || []).length, 1);
    assert.strictEqual(after.bidRounds[0].bids.length, 0);
    console.log('PASS no-bids->draft: empty round archived'); pass++;
  }

  // 3) Status guard: LIVE is not re-biddable.
  {
    const a = await byImei('900900000001');
    assert(a && a.status === 'LIVE', 'seed 01 should be LIVE');
    await expectConflict(() => admin.rebid(a._id, ADMIN), 're-bid');
    const after = await Auction.findById(a._id).lean();
    assert.strictEqual(after.status, 'LIVE', 'LIVE auction must be untouched');
    console.log('PASS status-guard: LIVE refused, unchanged'); pass++;
  }

  // 4) Money guard: a rebiddable auction with a Payment attached is refused.
  {
    const a = await byImei('900900000009'); // CANCELLED, no bids
    assert(a && a.status === 'CANCELLED', 'seed 09 should be CANCELLED');
    const pay = await Payment.create({
      userId: ADMIN, razorpayOrderId: `TEST-REBID-GUARD-${a._id}`,
      amountPaise: 100, purpose: 'AUCTION', auctionId: a._id, status: 'PAID',
    });
    try {
      await expectConflict(() => admin.rebid(a._id, ADMIN), 'attached');
      const after = await Auction.findById(a._id).lean();
      assert.strictEqual(after.status, 'CANCELLED', 'must be untouched when money attached');
      console.log('PASS money-guard: payment-attached refused, unchanged'); pass++;
    } finally {
      await Payment.deleteOne({ _id: pay._id });
    }
  }

  console.log(`\nALL ${pass}/4 PASSED`);
  await mongoose.disconnect();
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
