// One-off: move a LIVE/SCHEDULED auction back to DRAFT (unpublish). Refuses
// unless it is safe — no bids/orders/payments and never reached a sale — so a
// live listing people are already bidding on can't be yanked out from under
// them. Re-publishing recomputes startAt/imeiStatus, so only status is reset.
// Run: node scripts/_revert-to-draft.js <auctionId>
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const ID = process.argv[2];
const REVERTIBLE = [AUCTION_STATUS.LIVE, AUCTION_STATUS.SCHEDULED];

(async () => {
  assert(ID, 'usage: node scripts/_revert-to-draft.js <auctionId>');
  await connectDB();

  const a = await Auction.findById(ID).lean();
  assert(a, `no auction ${ID}`);

  const [bids, orders, pays] = await Promise.all([
    Bid.countDocuments({ auctionId: a._id }),
    Order.countDocuments({ auctionId: a._id }),
    Payment.countDocuments({ auctionId: a._id }),
  ]);

  assert(REVERTIBLE.includes(a.status), `status is ${a.status}; only LIVE/SCHEDULED can revert — refusing`);
  assert.strictEqual(a.bidCount || 0, 0, `bidCount=${a.bidCount}; refusing`);
  assert.strictEqual(bids, 0, `${bids} bid docs reference it; refusing`);
  assert.strictEqual(orders, 0, `${orders} order docs reference it; refusing`);
  assert.strictEqual(pays, 0, `${pays} payment docs reference it; refusing`);

  const claimed = await Auction.findOneAndUpdate(
    { _id: a._id, status: a.status },           // atomic: no concurrent bid slipped in
    { $set: { status: AUCTION_STATUS.DRAFT } },
    { new: true }
  );
  assert(claimed, 'status changed concurrently; refusing');
  assert.strictEqual(claimed.status, AUCTION_STATUS.DRAFT, 'not DRAFT after update');

  console.log(`REVERTED ${a.device?.brand} ${a.device?.model} [${a._id}] ${a.status} -> DRAFT  bids=${bids} orders=${orders} payments=${pays}`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
