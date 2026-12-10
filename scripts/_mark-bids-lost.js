/* One-off write: mark every bid on one auction as LOST. */
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Bid = require('../src/models/Bid.model');
const { BID_STATUS } = require('../src/constants/auctionEnums');

const AUCTION_ID = '6af43cf1835f978854cc370d';

(async () => {
  await connectDB();
  const before = await Bid.find({ auctionId: AUCTION_ID }).select('amountPaise status bidderId').lean();
  console.log(`${before.length} bid(s) before:`);
  before.forEach((b) => console.log(`  ₹${(b.amountPaise / 100).toLocaleString('en-IN')}  ${b.status}  ${b.bidderId}  [${b._id}]`));

  const res = await Bid.updateMany(
    { auctionId: AUCTION_ID, status: { $ne: BID_STATUS.LOST } },
    { status: BID_STATUS.LOST }
  );
  console.log(`\nmatched=${res.matchedCount} modified=${res.modifiedCount} -> all LOST`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
