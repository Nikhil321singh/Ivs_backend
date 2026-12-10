/* One-off: pull a PAYMENT_PENDING auction back to DRAFT, discarding its declared
 * (but UNPAID) winner so it can be re-listed. publish() only resets status/
 * startAt, so this also clears every won/close/cached field and deletes the bid
 * docs — otherwise a re-published listing would carry the stale winner.
 *
 * SAFETY: refuses unless the winner never paid — zero orders AND zero payments
 *         reference the auction, and soldAt/paymentId are unset. Dry-run by
 *         default; pass --commit to write. The status flip is atomic.
 *
 * Run: node scripts/_revert-payment-pending-to-draft.js <auctionId> [--commit]
 */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const ID = process.argv[2];
const COMMIT = process.argv.includes('--commit');

(async () => {
  assert(ID, 'usage: node scripts/_revert-payment-pending-to-draft.js <auctionId> [--commit]');
  await connectDB();

  const a = await Auction.findById(ID).lean();
  assert(a, `no auction ${ID}`);

  const [bids, orders, pays] = await Promise.all([
    Bid.countDocuments({ auctionId: a._id }),
    Order.countDocuments({ auctionId: a._id }),
    Payment.countDocuments({ auctionId: a._id }),
  ]);

  assert.strictEqual(a.status, AUCTION_STATUS.PAYMENT_PENDING, `status is ${a.status}; only PAYMENT_PENDING — refusing`);
  assert(!a.soldAt, 'soldAt is set — the sale completed; refusing');
  assert(!a.paymentId, 'paymentId is set — a payment is attached; refusing');
  assert.strictEqual(orders, 0, `${orders} order docs reference it; refusing`);
  assert.strictEqual(pays, 0, `${pays} payment docs reference it; refusing`);

  const label = `${a.device?.brand} ${a.device?.model} [${a._id}]`;
  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}`);
  console.log(`${label} ${a.status} -> DRAFT  (discards winner ${a.winnerId}, deletes ${bids} bid doc(s))`);

  if (!COMMIT) { await mongoose.disconnect(); return; }

  const claimed = await Auction.findOneAndUpdate(
    { _id: a._id, status: AUCTION_STATUS.PAYMENT_PENDING }, // atomic: nothing changed under us
    {
      $set: { status: AUCTION_STATUS.DRAFT, bidCount: 0, passedBidderIds: [] },
      $unset: {
        winnerId: '', winningBidId: '', salePricePaise: '', closedAt: '', paymentDueAt: '',
        currentBidId: '', currentBidderId: '', currentBidPaise: '',
      },
    },
    { new: true }
  );
  assert(claimed, 'status changed concurrently; refusing');
  await Bid.deleteMany({ auctionId: a._id });

  // Self-check: clean draft, no winner, no bids.
  const after = await Auction.findById(a._id).lean();
  const remaining = await Bid.countDocuments({ auctionId: a._id });
  assert.strictEqual(after.status, AUCTION_STATUS.DRAFT);
  assert(after.winnerId == null && after.currentBidId == null && (after.bidCount || 0) === 0);
  assert.strictEqual(remaining, 0);
  console.log(`REVERTED ${label} -> DRAFT  winner cleared, ${bids} bid(s) deleted`);

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
