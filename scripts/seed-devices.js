/**
 * Seeds 100 device listings (auctions) for the testing DB.
 *
 *   MONGODB_URI=mongodb+srv://... node scripts/seed-devices.js
 *
 * Idempotent: every auction is tagged in conditionNotes with the marker below,
 * so re-running deletes the previous batch (and their bids) before recreating.
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const User = require('../src/models/User.model');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const referralService = require('../src/services/referral.service');
const USER_STATUS = require('../src/constants/userStatus');
const USER_TYPE = require('../src/constants/userType');
const { AUCTION_STATUS, DEVICE_CONDITION, DIAGNOSTIC_STATUS } = require('../src/constants/auctionEnums');

const MARKER = '[seed-devices]';
const rupees = (inr) => inr * 100;
const hoursFromNow = (h) => new Date(Date.now() + h * 3600 * 1000);

const MODELS = [
  { brand: 'Apple', model: 'iPhone 15 Pro Max', base: 90000 },
  { brand: 'Apple', model: 'iPhone 15 Pro', base: 75000 },
  { brand: 'Apple', model: 'iPhone 14', base: 48000 },
  { brand: 'Apple', model: 'iPhone 13', base: 38000 },
  { brand: 'Apple', model: 'iPhone 12', base: 30000 },
  { brand: 'Samsung', model: 'Galaxy S23 Ultra', base: 65000 },
  { brand: 'Samsung', model: 'Galaxy S22', base: 40000 },
  { brand: 'OnePlus', model: '11 5G', base: 42000 },
  { brand: 'Google', model: 'Pixel 8 Pro', base: 70000 },
  { brand: 'Google', model: 'Pixel 7', base: 35000 },
];
const CONDITIONS = Object.values(DEVICE_CONDITION);
const STORAGES = [64, 128, 256, 512];
const COLORS = ['Black', 'Blue', 'Silver', 'Green', 'Natural Titanium'];
const PHOTO = { url: 'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?w=600&q=80', publicId: 'seed/device.jpg' };

async function ensureSeller() {
  const mobile = '9700000010';
  let user = await User.findOne({ countryCode: env.defaultCountryCode, mobile });
  if (!user) user = new User({ countryCode: env.defaultCountryCode, mobile });
  if (!user.referralCode) user.referralCode = await referralService.generateUniqueReferralCode();
  user.name = 'Seed Device Seller';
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

const seed = async () => {
  await mongoose.connect(env.mongodbUri);

  // wipe previous batch
  const marker = new RegExp(MARKER.replace(/[[\]]/g, '\\$&'));
  const old = await Auction.find({ conditionNotes: marker }, '_id');
  const oldIds = old.map((a) => a._id);
  if (oldIds.length) {
    await Bid.deleteMany({ auctionId: { $in: oldIds } });
    await Auction.deleteMany({ _id: { $in: oldIds } });
  }

  const seller = await ensureSeller();

  const docs = Array.from({ length: 100 }, (_, i) => {
    const m = MODELS[i % MODELS.length];
    const startInr = m.base + (i % 5) * 1000;
    return {
      sellerId: seller._id,
      status: AUCTION_STATUS.LIVE,
      device: {
        brand: m.brand,
        model: m.model,
        storageGb: STORAGES[i % STORAGES.length],
        color: COLORS[i % COLORS.length],
        imei: `35530108378${String(4000 + i).padStart(4, '0')}`,
      },
      condition: CONDITIONS[i % CONDITIONS.length],
      conditionNotes: `${MARKER} #${i + 1}`,
      photos: [PHOTO],
      diagnosticStatus: DIAGNOSTIC_STATUS.VERIFIED,
      imeiStatus: 'CLEAN',
      startPricePaise: rupees(startInr),
      bidIncrementPaise: rupees(500),
      startAt: hoursFromNow(-2),
      endAt: hoursFromNow((6 + (i % 10)) * 24),
      bidCount: 0,
    };
  });

  await Auction.insertMany(docs);

  const liveCount = await Auction.countDocuments({ status: AUCTION_STATUS.LIVE, conditionNotes: marker });
  /* eslint-disable no-console */
  console.log(`\n✅ Seeded ${docs.length} devices. Live now: ${liveCount}`);
  await mongoose.disconnect();
};

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
