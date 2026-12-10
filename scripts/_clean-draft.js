/* One-off: scrub a DRAFT auction that still carries live-sale leftovers (a
 * reverted listing whose won/bid/order state was never cleared) back to a true
 * blank draft, so a re-publish starts clean.
 *
 * Clears the won/cached fields, deletes the bid docs, and drops the UNPAID
 * orders + CREATED payments (abandoned checkouts). Refuses to run if anything
 * was ever paid — a PAID payment, or an order with paidAt set — so a real sale
 * can never be scrubbed. Dry-run by default; pass --commit to write.
 *
 * Run: node scripts/_clean-draft.js <auctionId> [--commit]
 */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');
const { PAYMENT_STATUS } = require('../src/constants/walletEnums');

const ID = process.argv[2];
const COMMIT = process.argv.includes('--commit');

(async () => {
  assert(ID, 'usage: node scripts/_clean-draft.js <auctionId> [--commit]');
  await connectDB();

  const a = await Auction.findById(ID).lean();
  assert(a, `no auction ${ID}`);
  assert.strictEqual(a.status, AUCTION_STATUS.DRAFT, `status is ${a.status}; only DRAFT — refusing`);
  assert(!a.soldAt && !a.paymentId, 'soldAt/paymentId set — this draft reached a real sale; refusing');

  const [bids, paidOrders, paidPays] = await Promise.all([
    Bid.countDocuments({ auctionId: a._id }),
    Order.countDocuments({ auctionId: a._id, paidAt: { $ne: null } }),
    Payment.countDocuments({ auctionId: a._id, status: { $ne: PAYMENT_STATUS.CREATED } }),
  ]);
  assert.strictEqual(paidOrders, 0, `${paidOrders} order(s) have paidAt set — refusing`);
  assert.strictEqual(paidPays, 0, `${paidPays} payment(s) are not CREATED — refusing`);

  const orders = await Order.countDocuments({ auctionId: a._id });
  const pays = await Payment.countDocuments({ auctionId: a._id });
  const label = `${a.device?.brand} ${a.device?.model} [${a._id}]`;
  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}`);
  console.log(`${label} DRAFT: clear winner ${a.winnerId}, delete ${bids} bid / ${orders} order / ${pays} payment doc(s)`);

  if (!COMMIT) { await mongoose.disconnect(); return; }

  const cleaned = await Auction.findOneAndUpdate(
    { _id: a._id, status: AUCTION_STATUS.DRAFT },
    {
      $set: { bidCount: 0, passedBidderIds: [] },
      $unset: {
        winnerId: '', winningBidId: '', salePricePaise: '', closedAt: '', paymentDueAt: '',
        currentBidId: '', currentBidderId: '', currentBidPaise: '',
      },
    },
    { new: true }
  );
  assert(cleaned, 'status changed concurrently; refusing');
  await Bid.deleteMany({ auctionId: a._id });
  await Order.deleteMany({ auctionId: a._id });
  await Payment.deleteMany({ auctionId: a._id });

  // Self-check: blank draft, no dangling docs.
  const after = await Auction.findById(a._id).lean();
  const [rb, ro, rp] = await Promise.all([
    Bid.countDocuments({ auctionId: a._id }),
    Order.countDocuments({ auctionId: a._id }),
    Payment.countDocuments({ auctionId: a._id }),
  ]);
  assert(after.status === AUCTION_STATUS.DRAFT && after.winnerId == null && after.currentBidId == null && (after.bidCount || 0) === 0);
  assert(rb === 0 && ro === 0 && rp === 0, 'dangling docs remain');
  console.log(`CLEANED ${label}: winner cleared, deleted ${bids} bid / ${orders} order / ${pays} payment doc(s)`);

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
