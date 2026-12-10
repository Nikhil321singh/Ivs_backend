/* One-off: remove a single bid and repair the auction's cached top-of-book.
 * Identifies the bid by bidder mobile + amount (optionally scoped to --auction).
 * After deleting it, the next-highest remaining bid becomes HIGHEST and the
 * auction's cached currentBid and bidCount are recomputed — or cleared if none.
 *
 * SAFETY: dry-run by default; --commit to write. Refuses unless the auction is
 * LIVE and exactly one bid matches. Run from repo root (.env target).
 *
 * Usage: node scripts/_remove-bid.js --mobile 8700797914 --amount 2175000 [--auction <id>] [--commit]
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const User = require('../src/models/User.model');
const { AUCTION_STATUS, BID_STATUS } = require('../src/constants/auctionEnums');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i !== -1 ? process.argv[i + 1] : null; };
const COMMIT = process.argv.includes('--commit');
const MOBILE = arg('mobile');
const AMOUNT = arg('amount') ? Number(arg('amount')) : null;
const AUCTION = arg('auction');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  if (!MOBILE || !AMOUNT) { console.error('need --mobile <10digits> --amount <paise>'); process.exit(1); }
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}  ${COMMIT ? '*** COMMIT ***' : '*** DRY RUN ***'}`);

  const user = await User.findOne({ mobile: MOBILE }).select('name _id').lean();
  if (!user) throw new Error(`no user with mobile ${MOBILE}`);

  const q = { bidderId: user._id, amountPaise: AMOUNT };
  if (AUCTION) q.auctionId = AUCTION;
  const bids = await Bid.find(q).lean();
  if (bids.length !== 1) throw new Error(`expected exactly 1 matching bid, found ${bids.length}${AUCTION ? '' : ' — pass --auction <id> to disambiguate'}`);
  const bid = bids[0];

  const a = await Auction.findById(bid.auctionId).lean();
  if (!a) throw new Error('auction not found');
  if (a.status !== AUCTION_STATUS.LIVE) throw new Error(`auction status=${a.status}, not LIVE — refusing`);

  const remaining = await Bid.find({ auctionId: a._id, _id: { $ne: bid._id } }).sort({ amountPaise: -1, createdAt: 1 }).lean();
  const nextTop = remaining[0] || null;
  const label = `${a.device.brand} ${a.device.model} (${a.device.imei}) [${a._id}]`;
  console.log(`\nauction: ${label} status=${a.status} bidCount=${a.bidCount}`);
  console.log(`remove:  ${r(bid.amountPaise)} ${bid.status} by ${user.name} [${bid._id}]`);
  console.log(`after:   ${nextTop ? `top -> ${r(nextTop.amountPaise)} (${remaining.length} bid(s) left)` : 'no bids left — cache cleared'}`);

  if (!COMMIT) { await mongoose.disconnect(); return; }

  await Bid.deleteOne({ _id: bid._id });
  if (nextTop) {
    await Bid.updateOne({ _id: nextTop._id }, { status: BID_STATUS.HIGHEST });
    await Auction.updateOne({ _id: a._id, status: AUCTION_STATUS.LIVE }, { $set: {
      currentBidId: nextTop._id, currentBidderId: nextTop.bidderId, currentBidPaise: nextTop.amountPaise, bidCount: remaining.length } });
  } else {
    await Auction.updateOne({ _id: a._id, status: AUCTION_STATUS.LIVE }, {
      $set: { bidCount: 0 }, $unset: { currentBidId: '', currentBidderId: '', currentBidPaise: '' } });
  }

  const after = await Auction.findById(a._id).lean();
  console.log(`\nDONE. bidCount=${after.bidCount} currentBidPaise=${r(after.currentBidPaise)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
