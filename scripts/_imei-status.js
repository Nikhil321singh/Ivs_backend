/* Read-only: print auction status for each IMEI passed.
   Run: node scripts/_imei-status.js <imei...> */
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');

const IMEIS = process.argv.slice(2).filter((a) => /^\d{14,16}$/.test(a));

(async () => {
  await connectDB();
  for (const imei of IMEIS) {
    const a = await Auction.findOne({ 'device.imei': imei }).sort({ createdAt: -1 }).lean();
    console.log(`${imei}  ${a ? `${a.status}  ${a.device.brand} ${a.device.model}` : 'NO AUCTION'}`);
  }
  await mongoose.disconnect();
})().catch((e) => { console.error(e.message); process.exit(1); });
