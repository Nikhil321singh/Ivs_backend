/* ===========================================================================
 * One-off admin fix: give a PAYMENT_EXPIRED auction's top bidder their payment
 * window back. This is the inverse of the terminal branch of
 * auctionCloser.passOfferDown — the one that fires when the holder misses their
 * window and no second-chance bidder is left:
 *
 *   status        PAYMENT_EXPIRED -> PAYMENT_PENDING
 *   winner        restored from the cached top of book (currentBid*)
 *   salePrice     -> currentBidPaise
 *   paymentDueAt  -> now + MINUTES
 *   top bid       EXPIRED -> WON
 *   passedBidderIds -> the restored bidder pulled out (so the cascade, if it
 *                   runs again, will re-offer them rather than skip them)
 *
 * Only handles the CLEAN single-holder shape: the cached top-of-book bid is the
 * one that EXPIRED. It refuses anything else (a real multi-bidder cascade would
 * need every lower EXPIRED bid reasoned about, which no live auction here has).
 * Leaves closedAt and any order/payment untouched.
 *
 * SAFETY: dry-run by default; --commit to write. The write is a guarded atomic
 *         update (status must still be PAYMENT_EXPIRED) so it is idempotent and
 *         refuses anything already changed. No notifications are sent.
 *
 * Usage: node scripts/_reopen-payment-expired.js 869376074119078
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
  const dueAt = new Date(now.getTime() + MINUTES * 60 * 1000);
  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}  payment window ${MINUTES} min -> paymentDueAt ${dueAt.toISOString()}\n`);

  for (const imei of IMEIS) {
    const a = await Auction.findOne({ 'device.imei': imei }).lean();
    const label = a ? `${a.device.brand} ${a.device.model} (${imei})` : imei;
    if (!a) { console.log(`SKIP ${imei}: no auction`); continue; }
    if (a.status !== AUCTION_STATUS.PAYMENT_EXPIRED) { console.log(`SKIP ${label}: status=${a.status}, not PAYMENT_EXPIRED`); continue; }
    if (!a.currentBidId) { console.log(`SKIP ${label}: no cached top bid to restore`); continue; }

    const top = await Bid.findById(a.currentBidId).lean();
    if (!top || top.status !== BID_STATUS.EXPIRED) {
      console.log(`SKIP ${label}: top bid [${a.currentBidId}] is ${top ? top.status : 'missing'}, not EXPIRED — not the clean single-holder shape`);
      continue;
    }

    if (!COMMIT) {
      console.log(`WOULD REOPEN ${label}: winner ${a.currentBidderId} at ${r(a.currentBidPaise)} [${a.currentBidId}], ${MINUTES} min to pay`);
      continue;
    }

    // Guarded claim: only fires while still exactly PAYMENT_EXPIRED.
    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: AUCTION_STATUS.PAYMENT_EXPIRED },
      {
        $set: {
          status: AUCTION_STATUS.PAYMENT_PENDING,
          winnerId: a.currentBidderId,
          winningBidId: a.currentBidId,
          salePricePaise: a.currentBidPaise,
          paymentDueAt: dueAt,
        },
        $pull: { passedBidderIds: a.currentBidderId },
      },
      { new: true }
    );
    if (!claimed) { console.log(`SKIP ${label}: changed under us (no longer PAYMENT_EXPIRED)`); continue; }

    await Bid.updateOne({ _id: a.currentBidId }, { status: BID_STATUS.WON });

    // Self-check: pending again, winner restored, open window, top bid WON.
    const after = await Auction.findById(a._id).lean();
    const bid = await Bid.findById(a.currentBidId).lean();
    assert.strictEqual(after.status, AUCTION_STATUS.PAYMENT_PENDING);
    assert.strictEqual(String(after.winnerId), String(a.currentBidderId));
    assert(after.paymentDueAt > now);
    assert(!(after.passedBidderIds || []).some((id) => String(id) === String(a.currentBidderId)));
    assert.strictEqual(bid.status, BID_STATUS.WON);
    console.log(`REOPENED ${label}: PAYMENT_PENDING, winner ${after.winnerId} pays ${r(after.salePricePaise)} by ${after.paymentDueAt.toISOString()}`);
  }

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
