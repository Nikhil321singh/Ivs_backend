/* Seed a batch of LIVE (under-bidding) auctions into the harsh test DB — varied
   devices, prices and end times, some with existing bids. Idempotent via IMEI
   prefix. Run: node scripts/_seed-harsh-live.js */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const User = require('../src/models/User.model');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const { AUCTION_STATUS, BID_STATUS } = require('../src/constants/auctionEnums');

const PREFIX = '9007000000'; // marker for this seed's IMEIs
const inr = (n) => n * 100;
const h = (n) => new Date(Date.now() + n * 3600 * 1000);
const m = (n) => new Date(Date.now() + n * 60 * 1000);
const photos = [{ url: 'https://example.test/p.jpg', publicId: 'auctions/p.jpg' }];

const mkUser = (mobile, extra = {}) =>
  User.findOneAndUpdate(
    { mobile },
    { mobile, countryCode: '+91', isMobileVerified: true, ...extra },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

// brand, model, storageGb, color, condition, startInr, incrInr, buyNowInr, endsAt, bids:[inr...]
const CATALOG = [
  ['Apple', 'iPhone 15 Pro', 256, 'Natural Titanium', 'A+', 70000, 500, 95000, h(72), [72500, 74000]],
  ['Apple', 'iPhone 14', 128, 'Purple', 'A', 45000, 500, 62000, h(26), [46000]],
  ['Samsung', 'Galaxy S24 Ultra', 512, 'Titanium Black', 'A+', 80000, 1000, 110000, h(5), [82000, 84000, 86000]],
  ['Apple', 'iPhone 13', 128, 'Midnight', 'B+', 32000, 250, 46000, m(40), []],
  ['OnePlus', 'OnePlus 12', 256, 'Flowy Emerald', 'A', 38000, 500, 52000, h(18), [39000]],
  ['Samsung', 'Galaxy S23', 256, 'Lavender', 'B+', 42000, 500, 58000, m(20), []],
  ['Google', 'Pixel 8 Pro', 128, 'Obsidian', 'A', 48000, 500, 66000, h(48), [49000, 50000]],
  ['Apple', 'iPhone 12', 64, 'Black', 'B', 24000, 250, 34000, h(2), []],
];

(async () => {
  await mongoose.connect(env.mongodbUri);
  console.log('seeding into db:', mongoose.connection.name);

  const prev = await Auction.find({ 'device.imei': new RegExp('^' + PREFIX) }).select('_id').lean();
  const prevIds = prev.map((a) => a._id);
  await Bid.deleteMany({ auctionId: { $in: prevIds } });
  await Auction.deleteMany({ _id: { $in: prevIds } });

  const seller = await mkUser('9008000001', { name: 'Harsh Seller', kycCompleted: true });
  const bidders = [
    await mkUser('9008000002', { name: 'Buyer One', kycCompleted: true }),
    await mkUser('9008000003', { name: 'Rival Two', kycCompleted: true }),
    await mkUser('9008000004', { name: 'Bidder Three', kycCompleted: true }),
  ];

  console.log('\nseeded LIVE auctions:');
  for (let i = 0; i < CATALOG.length; i += 1) {
    const [brand, model, storageGb, color, condition, startInr, incrInr, buyNowInr, endsAt, bidInrs] = CATALOG[i];
    const imei = PREFIX + String(10 + i);

    const a = await Auction.create({
      sellerId: seller._id,
      sellerType: 'PLATFORM',
      status: AUCTION_STATUS.LIVE,
      device: { brand, model, storageGb, color, imei },
      condition,
      photos,
      startPricePaise: inr(startInr),
      bidIncrementPaise: inr(incrInr),
      buyNowPricePaise: inr(buyNowInr),
      startAt: h(-1),
      endAt: endsAt,
      originalEndAt: endsAt,
    });

    // Lay down any seed bids; last one is the current highest.
    let top = null;
    for (let b = 0; b < bidInrs.length; b += 1) {
      const bidder = bidders[b % bidders.length];
      const isTop = b === bidInrs.length - 1;
      const bid = await Bid.create({
        auctionId: a._id,
        bidderId: bidder._id,
        amountPaise: inr(bidInrs[b]),
        status: isTop ? BID_STATUS.HIGHEST : BID_STATUS.OUTBID,
      });
      if (isTop) top = { bid, bidder, amountPaise: inr(bidInrs[b]) };
    }
    if (top) {
      await Auction.updateOne(
        { _id: a._id },
        { $set: { currentBidId: top.bid._id, currentBidderId: top.bidder._id, currentBidPaise: top.amountPaise, bidCount: bidInrs.length } }
      );
    }

    const ends = Math.round((endsAt.getTime() - Date.now()) / 60000);
    console.log(`  ${brand} ${model} (${condition})  imei=${imei}  start=₹${startInr.toLocaleString('en-IN')}  bids=${bidInrs.length}  ends in ${ends}m`);
  }

  console.log(`\n${CATALOG.length} LIVE auctions seeded. Bidder mobiles: 9008000002 / 9008000003 / 9008000004`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
