/* ===========================================================================
 * One-off admin fix: pull WON (PAYMENT_PENDING) auctions back to LIVE for a
 * short window, so bidding reopens. This is the exact inverse of what
 * auctionCloser.closeAuction + settleBidsAndNotify wrote when it closed:
 *
 *   status        PAYMENT_PENDING -> LIVE
 *   endAt         -> now + MINUTES (the reopened window)
 *   winnerId/winningBidId/salePricePaise/closedAt/paymentDueAt -> null
 *   top bid       WON  -> HIGHEST
 *   other bids    LOST -> OUTBID
 *
 * The cached top of the book (currentBidId/currentBidderId/currentBidPaise/
 * bidCount) is left untouched — closeAuction never changed it, so it is still
 * the live state bid.service.js reads. When endAt passes, the normal sweeper
 * closes it again back to PAYMENT_PENDING.
 *
 * SAFETY: dry-run by default; pass --commit to write. The write is a guarded
 *         atomic update (status must still be PAYMENT_PENDING) so it is
 *         idempotent and refuses anything already changed. No notifications are
 *         sent. Does NOT touch the stale CREATED order/payment on these
 *         auctions (separate anomaly).
 *
 * Usage: node scripts/reopen-auction-live.js 350611987807591 352094708033706
 *        add --commit to write; --minutes defaults to 15
 * ======================================================================== */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const { AUCTION_STATUS, BID_STATUS } = require('../src/constants/auctionEnums');

const COMMIT = process.argv.includes('--commit');
const mi = process.argv.indexOf('--minutes');
const MINUTES = mi !== -1 && process.argv[mi + 1] ? Number(process.argv[mi + 1]) : 15;
const IMEIS = process.argv.slice(2).filter((a) => /^\d{14,16}$/.test(a));

const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  assert(IMEIS.length, 'pass one or more IMEIs');
  assert(MINUTES > 0, '--minutes must be positive');
  await connectDB();

  const now = new Date();
  const endAt = new Date(now.getTime() + MINUTES * 60 * 1000);
  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}  reopen for ${MINUTES} min -> endAt ${endAt.toISOString()}\n`);

  for (const imei of IMEIS) {
    const a = await Auction.findOne({ 'device.imei': imei }).lean();
    const label = a ? `${a.device.brand} ${a.device.model} (${imei})` : imei;
    if (!a) { console.log(`SKIP ${imei}: no auction`); continue; }
    if (a.status !== AUCTION_STATUS.PAYMENT_PENDING) { console.log(`SKIP ${label}: status=${a.status}, not PAYMENT_PENDING`); continue; }
    if (!a.currentBidId) { console.log(`SKIP ${label}: no cached top bid to go live with`); continue; }

    if (!COMMIT) {
      console.log(`WOULD REOPEN ${label}: top bid ${r(a.currentBidPaise)} [${a.currentBidId}] -> HIGHEST, ${a.bidCount - 1} other -> OUTBID`);
      continue;
    }

    // Guarded claim: only fires while still exactly PAYMENT_PENDING.
    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: AUCTION_STATUS.PAYMENT_PENDING },
      {
        $set: { status: AUCTION_STATUS.LIVE, endAt },
        $unset: { winnerId: '', winningBidId: '', salePricePaise: '', closedAt: '', paymentDueAt: '' },
      },
      { new: true }
    );
    if (!claimed) { console.log(`SKIP ${label}: changed under us (no longer PAYMENT_PENDING)`); continue; }

    await Bid.updateOne({ _id: a.currentBidId }, { status: BID_STATUS.HIGHEST });
    await Bid.updateMany(
      { auctionId: a._id, _id: { $ne: a.currentBidId } },
      { status: BID_STATUS.OUTBID }
    );

    // Self-check: end state is live, open, with a HIGHEST top bid.
    const after = await Auction.findById(a._id).lean();
    const top = await Bid.findById(a.currentBidId).lean();
    assert.strictEqual(after.status, AUCTION_STATUS.LIVE);
    assert(after.endAt > now && after.winnerId == null && after.paymentDueAt == null);
    assert.strictEqual(top.status, BID_STATUS.HIGHEST);
    console.log(`REOPENED ${label}: LIVE until ${after.endAt.toISOString()}, top ${r(after.currentBidPaise)} HIGHEST`);
  }

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
