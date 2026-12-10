const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const settingsService = require('../src/services/settings.service');
const { SETTING_KEYS } = require('../src/constants/settings');
(async () => {
  await connectDB();
  const a = await Auction.findById('6aed78c2835f978854ca0b49').lean();
  console.log('currentBidderId=', a.currentBidderId);
  console.log('currentBidId=', a.currentBidId);
  console.log('currentBidPaise=', a.currentBidPaise);
  console.log('passedBidderIds=', a.passedBidderIds);
  console.log('status=', a.status);
  const h = await settingsService.get(SETTING_KEYS.AUCTION_PAYMENT_WINDOW_HOURS);
  console.log('AUCTION_PAYMENT_WINDOW_HOURS=', h);
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
