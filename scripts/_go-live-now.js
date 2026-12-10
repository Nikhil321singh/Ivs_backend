/* ===========================================================================
 * One-off admin fix: push SCHEDULED auctions LIVE instantly with a given end
 * time. The go-live rule the sweeper enforces is SCHEDULED + startAt<=now +
 * endAt>now -> LIVE (auctionCloser.activateDue), so this just sets startAt=now,
 * the requested endAt, and flips the status in one guarded atomic write.
 *
 * SAFETY: dry-run by default; pass --commit to write. Gated on status still
 *         SCHEDULED and bidCount 0 (a scheduled auction cannot have bids, but
 *         the guard keeps it idempotent and refuses anything already changed).
 *
 * Usage: node scripts/_go-live-now.js <imei...> --end 2026-12-05T09:59:00.000Z
 *        add --commit to write. --end is an absolute UTC ISO time.
 * ======================================================================== */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const COMMIT = process.argv.includes('--commit');
const ei = process.argv.indexOf('--end');
const mi = process.argv.indexOf('--minutes');
const IMEIS = process.argv.slice(2).filter((a) => /^\d{14,16}$/.test(a));
// A listing with no bids yet — scheduled, or closed having drawn none — can be
// (re)opened; either way there is no winner/bid state to reconcile.
const SOURCE_STATUSES = [AUCTION_STATUS.SCHEDULED, AUCTION_STATUS.ENDED_NO_BIDS];

(async () => {
  assert(IMEIS.length, 'pass one or more IMEIs');
  const now = new Date();
  // --minutes / --end override; if neither is given each auction keeps its own
  // already-scheduled endAt (just go live now without moving the finish line).
  const END = mi !== -1 && process.argv[mi + 1]
    ? new Date(now.getTime() + Number(process.argv[mi + 1]) * 60 * 1000)
    : (ei !== -1 && process.argv[ei + 1] ? new Date(process.argv[ei + 1]) : null);
  assert(END == null || !isNaN(END.getTime()), 'bad --end time');
  assert(END == null || END > now, `end ${END && END.toISOString()} is not in the future`);
  await connectDB();

  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}  go LIVE now -> endAt ${END ? END.toISOString() : '(keep scheduled end)'}\n`);

  for (const imei of IMEIS) {
    // A device may have several auction rows (re-listed); act on the newest.
    const a = await Auction.findOne({ 'device.imei': imei }).sort({ createdAt: -1 }).lean();
    const label = a ? `${a.device.brand} ${a.device.model} (${imei})` : imei;
    if (!a) { console.log(`SKIP ${imei}: no auction`); continue; }
    if (!SOURCE_STATUSES.includes(a.status)) { console.log(`SKIP ${label}: status=${a.status}, not ${SOURCE_STATUSES.join('/')}`); continue; }
    const end = END || a.endAt;
    if (!(end > now)) { console.log(`SKIP ${label}: no future end (endAt=${a.endAt ? a.endAt.toISOString() : '—'}); pass --end/--minutes`); continue; }

    if (!COMMIT) {
      console.log(`WOULD GO LIVE ${label}: ${a.status} -> LIVE, startAt=now, endAt=${end.toISOString()} (was ${a.endAt ? a.endAt.toISOString() : '—'})`);
      continue;
    }

    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: { $in: SOURCE_STATUSES }, bidCount: 0 },
      { $set: { status: AUCTION_STATUS.LIVE, startAt: now, endAt: end }, $unset: { closedAt: '' } },
      { new: true }
    );
    if (!claimed) { console.log(`SKIP ${label}: changed under us (no longer ${SOURCE_STATUSES.join('/')} with 0 bids)`); continue; }

    assert.strictEqual(claimed.status, AUCTION_STATUS.LIVE);
    assert(claimed.startAt <= now && claimed.endAt.getTime() === end.getTime());
    console.log(`LIVE ${label}: until ${claimed.endAt.toISOString()}`);
  }

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
