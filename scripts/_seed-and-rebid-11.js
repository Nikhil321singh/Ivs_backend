/* Seed one auction with 11 REAL bid documents, rebid it via the real admin
   service, and assert all 11 land in bidRounds. Idempotent via a marker IMEI.
   Run: MONGODB_URI=<test> node scripts/_seed-and-rebid-11.js */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const User = require('../src/models/User.model');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const admin = require('../src/admin/services/auction.admin.service');
const { AUCTION_STATUS, BID_STATUS } = require('../src/constants/auctionEnums');

const IMEI = '990011000011';
const h = (n) => new Date(Date.now() + n * 3600 * 1000);
const r = (p) => '₹' + (p / 100).toLocaleString('en-IN');

(async () => {
  await connectDB();
  assert(mongoose.connection.name === 'test', `refusing: not the test db (${mongoose.connection.name})`);

  // Wipe any previous run of this seed.
  const prev = await Auction.find({ 'device.imei': IMEI }).select('_id').lean();
  await Bid.deleteMany({ auctionId: { $in: prev.map((a) => a._id) } });
  await Auction.deleteMany({ _id: { $in: prev.map((a) => a._id) } });

  const mkUser = (mobile, name) =>
    User.findOneAndUpdate(
      { mobile },
      { mobile, name, countryCode: '+91', isMobileVerified: true },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

  const seller = await mkUser('9701100000', 'Rebid11 Seller');
  const bidders = [];
  for (let i = 1; i <= 11; i++) bidders.push(await mkUser(`97011000${String(i).padStart(2, '0')}`, `Bidder ${i}`));

  // Auction that closed PAYMENT_EXPIRED (a winner was declared, then lapsed).
  const auction = await Auction.create({
    sellerId: seller._id,
    sellerType: 'PLATFORM',
    status: AUCTION_STATUS.PAYMENT_EXPIRED,
    device: { brand: 'Apple', model: 'iPhone 12', storageGb: 128, color: 'Black', imei: IMEI },
    condition: 'B+',
    photos: [{ url: 'https://example.test/p.jpg', publicId: 'auctions/p.jpg' }],
    startPricePaise: 2000000,
    bidIncrementPaise: 100000,
    startAt: h(-6),
    endAt: h(-5),
    originalEndAt: h(-5),
    closedAt: h(-5),
    bidCount: 11,
  });

  // 11 real bids, ascending; the top one EXPIRED (lapsed winner), rest LOST.
  const bidDocs = [];
  for (let i = 0; i < 11; i++) {
    const amountPaise = 2000000 + i * 100000; // ₹20,000 .. ₹30,000
    bidDocs.push(
      await Bid.create({
        auctionId: auction._id,
        bidderId: bidders[i]._id,
        amountPaise,
        status: i === 10 ? BID_STATUS.EXPIRED : BID_STATUS.LOST,
      })
    );
  }
  const top = bidDocs[10];
  await Auction.updateOne(
    { _id: auction._id },
    { $set: { currentBidId: top._id, currentBidderId: top.bidderId, currentBidPaise: top.amountPaise } }
  );

  const liveBefore = await Bid.countDocuments({ auctionId: auction._id });
  console.log(`seeded PAYMENT_EXPIRED auction ${auction._id} with ${liveBefore} real bids\n`);
  assert.strictEqual(liveBefore, 11, 'should have 11 live bids before rebid');

  // --- the real admin action ---
  await admin.rebid(auction._id, new mongoose.Types.ObjectId());

  const after = await Auction.findById(auction._id).lean();
  const liveAfter = await Bid.countDocuments({ auctionId: auction._id });
  const round = (after.bidRounds || [])[0];

  console.log('AFTER REBID:');
  console.log('  status        =', after.status);
  console.log('  live Bid docs =', liveAfter);
  console.log('  bidRounds     =', (after.bidRounds || []).length);
  console.log('  round1 outcome=', round?.outcome, '| archived bids =', round?.bids?.length);
  (round?.bids || [])
    .slice()
    .sort((a, b) => b.amountPaise - a.amountPaise)
    .forEach((b, i) => console.log(`    ${i + 1}. ${r(b.amountPaise)}  ${b.status}  bidder=${b.bidderId}`));

  assert.strictEqual(after.status, AUCTION_STATUS.DRAFT, 'should be DRAFT');
  assert.strictEqual(liveAfter, 0, 'live bids cleared');
  assert.strictEqual((after.bidRounds || []).length, 1, 'one round archived');
  assert.strictEqual(round.bids.length, 11, 'ALL 11 bids archived');
  const distinct = new Set(round.bids.map((b) => String(b.bidderId))).size;
  assert.strictEqual(distinct, 11, '11 distinct bidders preserved');
  console.log('\nPASS: all 11 bidders archived into bidRounds, live book cleared, listing is DRAFT.');

  await mongoose.disconnect();
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
