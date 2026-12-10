/* ===========================================================================
 * One-off admin fix: edit start / buy-now price on a LIVE auction. The admin
 * edit endpoint only accepts DRAFT listings, so a price change on a device
 * that is already live has no app path.
 *
 * SAFETY: dry-run by default; pass --commit to write. The write is a guarded
 *         atomic update (status must still be LIVE and bidCount still 0) so it
 *         refuses to silently reprice an auction that has taken a bid — a bid
 *         below the new start price would otherwise be orphaned.
 *
 * Usage: node scripts/edit-live-price.js <imei> --start 2600000 --buynow 2700000
 *        add --commit to write. Prices are in paise.
 * ======================================================================== */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const COMMIT = process.argv.includes('--commit');
const num = (flag) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? Number(process.argv[i + 1]) : null;
};
const START = num('--start');
const BUYNOW = num('--buynow');
const IMEI = process.argv.slice(2).find((a) => /^\d{14,16}$/.test(a));

const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  assert(IMEI, 'pass an IMEI');
  assert(Number.isInteger(START) && START >= 0, '--start <paise> required');
  assert(BUYNOW == null || (Number.isInteger(BUYNOW) && BUYNOW > START), '--buynow must be a whole number of paise greater than --start');
  await connectDB();

  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}\n`);

  const a = await Auction.findOne({ 'device.imei': IMEI }).lean();
  assert(a, `no auction for imei ${IMEI}`);
  const label = `${a.device.brand} ${a.device.model} (${IMEI}) [${a._id}]`;
  assert(a.status === AUCTION_STATUS.LIVE, `${label}: status=${a.status}, not LIVE`);
  assert(a.bidCount === 0, `${label}: has ${a.bidCount} bid(s) — refusing to reprice`);

  console.log(`${label}`);
  console.log(`  start  ${r(a.startPricePaise)} -> ${r(START)}`);
  console.log(`  buyNow ${r(a.buyNowPricePaise)} -> ${r(BUYNOW)}`);

  if (!COMMIT) { await mongoose.disconnect(); return; }

  // Guarded claim: only fires while still LIVE with no bids.
  const claimed = await Auction.findOneAndUpdate(
    { _id: a._id, status: AUCTION_STATUS.LIVE, bidCount: 0 },
    { $set: { startPricePaise: START, buyNowPricePaise: BUYNOW } },
    { new: true }
  );
  assert(claimed, `${label}: changed under us (no longer LIVE with 0 bids)`);

  assert.strictEqual(claimed.startPricePaise, START);
  assert.strictEqual(claimed.buyNowPricePaise, BUYNOW);
  console.log(`\nUPDATED ${label}: start ${r(claimed.startPricePaise)}, buyNow ${r(claimed.buyNowPricePaise)}`);

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
