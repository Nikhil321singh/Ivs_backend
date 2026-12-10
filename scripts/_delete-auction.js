// One-off: hard-delete a single auction document. Irreversible, so it refuses
// unless the auction is safe to remove — no bids, orders, or payments point at
// it, and it never reached a sale.
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const ID = process.argv[2] || '6afbfe6654e9081f1ec23463';
const SOLD_STATES = [AUCTION_STATUS.SOLD, AUCTION_STATUS.PAYMENT_PENDING, AUCTION_STATUS.BUY_NOW_RESERVED];

(async () => {
  await connectDB();

  const a = await Auction.findById(ID).lean();
  assert(a, `no auction ${ID}`);

  const [bids, orders, pays] = await Promise.all([
    Bid.countDocuments({ auctionId: a._id }),
    Order.countDocuments({ auctionId: a._id }),
    Payment.countDocuments({ auctionId: a._id }),
  ]);

  // Refuse if anything would be orphaned or if money/sale was ever involved.
  assert(!SOLD_STATES.includes(a.status), `status is ${a.status}; has/had a sale — refusing`);
  assert.strictEqual(a.bidCount || 0, 0, `bidCount=${a.bidCount}; refusing`);
  assert.strictEqual(bids, 0, `${bids} bid docs reference it; refusing`);
  assert.strictEqual(orders, 0, `${orders} order docs reference it; refusing`);
  assert.strictEqual(pays, 0, `${pays} payment docs reference it; refusing`);

  const res = await Auction.deleteOne({ _id: a._id });
  assert.strictEqual(res.deletedCount, 1, 'delete did not remove exactly one doc');
  assert.strictEqual(await Auction.countDocuments({ _id: a._id }), 0, 'still present after delete');

  console.log(`DELETED ${a.device?.brand} ${a.device?.model} [${a._id}] status=${a.status} bids=${bids} orders=${orders} payments=${pays}`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
