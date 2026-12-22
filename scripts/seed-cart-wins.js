/**
 * Seeds auctions already WON by a given buyer and awaiting payment, so the
 * auction-cart multi-select flow (My Bids -> Successful -> Add to cart -> Pay)
 * can be tested without actually running a live auction to completion.
 *
 *   MOBILE=9988331757 COUNT=3 node scripts/seed-cart-wins.js
 *   MOBILE=9988331757 COUNT=1 DUE_SECONDS=30 node scripts/seed-cart-wins.js
 *
 * DUE_SECONDS controls the payment window (paymentDueAt), default 7200 (2h).
 * Pass a short value (e.g. 30) to test the payment-expiry/cascade path. Each
 * distinct DUE_SECONDS gets its own batch tag, so seeding a short-window item
 * does not wipe a previously-seeded longer-window batch.
 *
 * Each item is a real Bid (status WON) + an Auction in PAYMENT_PENDING with
 * winnerId/winningBidId set to match — exactly what cartCheckout.service.js's
 * evaluateForCart requires to be payable. Idempotent: tagged with the marker
 * below and re-run wipes its own previous batch (+ bids) first.
 *
 * Price floor: evaluateForCart drops any item with amountPaise <= 0, and
 * Razorpay itself rejects an order under ₹1 — so this seeds at the cheapest
 * amount that is actually payable, ₹1 (100 paise) per device, not ₹0.
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const User = require('../src/models/User.model');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const referralService = require('../src/services/referral.service');
const USER_STATUS = require('../src/constants/userStatus');
const USER_TYPE = require('../src/constants/userType');
const { AUCTION_STATUS, BID_STATUS, DEVICE_CONDITION, DIAGNOSTIC_STATUS } = require('../src/constants/auctionEnums');

const MOBILE = process.env.MOBILE || '9988331757';
const COUNT = Math.max(1, parseInt(process.env.COUNT, 10) || 3);
const PRICE_PAISE = Math.max(100, parseInt(process.env.PRICE_PAISE, 10) || 100); // floor ₹1
const DUE_SECONDS = Math.max(5, parseInt(process.env.DUE_SECONDS, 10) || 7200); // default 2h
// Distinct tag per DUE_SECONDS so a short-window test batch and the default
// long-window batch never wipe each other out on re-run.
const MARKER = `[seed-cart-wins:${DUE_SECONDS}s]`;

const minsFromNow = (mins) => new Date(Date.now() + mins * 60 * 1000);
const secsFromNow = (secs) => new Date(Date.now() + secs * 1000);

const PHOTOS = [
  'https://images.unsplash.com/photo-1695048133142-1a20484d2569?w=600&q=80', // 15 Pro
  'https://images.unsplash.com/photo-1678652197831-2d180705cd2c?w=600&q=80', // 14
  'https://images.unsplash.com/photo-1663499482519-0d8d3e3a8e9d?w=600&q=80', // 13
];
const photoObj = (url, i) => ({ url, publicId: `seed/${MARKER}-${i}` });

const DEVICES = [
  { model: 'iPhone 15 Pro', storageGb: 256, color: 'Natural Titanium' },
  { model: 'iPhone 14', storageGb: 128, color: 'Blue' },
  { model: 'iPhone 13', storageGb: 128, color: 'Midnight' },
  { model: 'iPhone 12', storageGb: 64, color: 'Black' },
  { model: 'iPhone SE', storageGb: 64, color: 'White' },
];

async function ensureUser(name, mobile) {
  let user = await User.findOne({ countryCode: env.defaultCountryCode, mobile });
  if (!user) user = new User({ countryCode: env.defaultCountryCode, mobile });
  if (!user.referralCode) user.referralCode = await referralService.generateUniqueReferralCode();
  user.name = name;
  user.userType = USER_TYPE.INDIVIDUAL;
  user.phone = mobile;
  if (!user.email) user.email = `seed+${mobile}@example.com`;
  user.isMobileVerified = true;
  user.aadhaarVerified = true;
  user.kycCompleted = true;
  user.status = USER_STATUS.ACTIVE;
  await user.save();
  return user;
}

let imeiSeq = 355301090100001;

const seed = async () => {
  await mongoose.connect(env.mongodbUri);
  console.log('Connected | db:', mongoose.connection.db.databaseName);
  if (/cluster0\.a5plujs|cluster0\.zpfnovu/.test(env.mongodbUri)) {
    throw new Error('Refusing to seed: this looks like a shared/other cluster, not the intended test db.');
  }

  // Wipe this script's previous batch (+ its bids) so re-runs never duplicate.
  const old = await Auction.find({ conditionNotes: new RegExp(MARKER.replace(/[[\]]/g, '\\$&')) }, '_id');
  const oldIds = old.map((a) => a._id);
  if (oldIds.length) {
    await Bid.deleteMany({ auctionId: { $in: oldIds } });
    await Auction.deleteMany({ _id: { $in: oldIds } });
    console.log('Wiped previous batch:', oldIds.length);
  }

  const seller = await ensureUser('Cart Test Seller', '9700000099');
  const buyer = await ensureUser('Test', MOBILE);

  const created = [];
  for (let i = 0; i < COUNT; i += 1) {
    const d = DEVICES[i % DEVICES.length];
    const photo = PHOTOS[i % PHOTOS.length];

    // eslint-disable-next-line no-await-in-loop
    const bid = await Bid.create({
      auctionId: new mongoose.Types.ObjectId(), // placeholder, fixed below
      bidderId: buyer._id,
      amountPaise: PRICE_PAISE,
      status: BID_STATUS.WON,
    });

    // eslint-disable-next-line no-await-in-loop
    const auction = await Auction.create({
      sellerId: seller._id,
      status: AUCTION_STATUS.PAYMENT_PENDING,
      device: { brand: 'Apple', ...d, imei: String(imeiSeq++) },
      condition: DEVICE_CONDITION.A_PLUS,
      conditionNotes: `${MARKER} win-${i + 1}`,
      photos: [photoObj(photo, i)],
      diagnosticStatus: DIAGNOSTIC_STATUS.VERIFIED,
      imeiStatus: 'CLEAN',
      startPricePaise: PRICE_PAISE,
      bidIncrementPaise: 100,
      startAt: minsFromNow(-120),
      endAt: minsFromNow(-1),
      closedAt: new Date(),
      currentBidPaise: PRICE_PAISE,
      currentBidderId: buyer._id,
      currentBidId: bid._id,
      bidCount: 1,
      winnerId: buyer._id,
      winningBidId: bid._id,
      salePricePaise: PRICE_PAISE,
      // Short windows are the point when DUE_SECONDS is set low — the sweeper's
      // expireUnpaid pass WILL flip this to PAYMENT_EXPIRED once it lapses.
      paymentDueAt: secsFromNow(DUE_SECONDS),
    });

    bid.auctionId = auction._id;
    // eslint-disable-next-line no-await-in-loop
    await bid.save();

    created.push({ auctionId: String(auction._id), device: `${d.model} ${d.storageGb}GB`, priceInr: PRICE_PAISE / 100 });
  }

  /* eslint-disable no-console */
  console.log(`\n✅ Seeded ${created.length} won/awaiting-payment auction(s) for ${MOBILE}:`);
  created.forEach((c) => console.log(`   - ${c.device} — ₹${c.priceInr} — ${c.auctionId}`));
  console.log('\nOpen My Bids -> Successful in the app, select them, and pay via the cart.');
  await mongoose.disconnect();
};

seed().catch(async (err) => {
  console.error('Seed failed:', err.message);
  await mongoose.disconnect();
  process.exit(1);
});
