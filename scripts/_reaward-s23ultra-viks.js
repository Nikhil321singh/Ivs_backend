// One-off admin fix: pass S23 Ultra 6b053fbb4270d8add79963bb down from the
// ₹39,000 winner (not yet paid, window still open) to vikS's ₹38,500 bid, per
// explicit instruction to push now (skipping the ₹38,750 bidder who already
// expired/passed). Mirrors auctionCloser.passOfferDown: winner fields + bid
// statuses + fresh payment window + "second chance" push. The displaced ₹39,000
// winner's bid is set LOST with NO push.
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const settingsService = require('../src/services/settings.service');
const notificationService = require('../src/services/notification.service');
const { SETTING_KEYS } = require('../src/constants/settings');
const { NOTIFICATION_TYPE } = require('../src/constants/notification');
const { AUCTION_STATUS, BID_STATUS } = require('../src/constants/auctionEnums');

const COMMIT = process.argv.includes('--commit');
const AUCTION_ID = '6b053fbb4270d8add79963bb';
const NEW_BIDDER = '6ac8b14128faf8a1ca50e089'; // vikS, ₹38,500 bidder (was LOST)
const NEW_BID = '6b0547144270d8add79970dc'; // their ₹38,500 bid
const CUR_WINNER = '6a8d2da92fcf88d22afccbe4'; // current ₹39,000 winner to displace
const CUR_BID = '6b058ce34270d8add799a745'; // their ₹39,000 bid -> LOST
const PRICE = 3850000; // ₹38,500 in paise

const rupees = (p) => `₹${(p / 100).toLocaleString('en-IN')}`;

(async () => {
  await connectDB();

  const auction = await Auction.findById(AUCTION_ID);
  const newBid = await Bid.findById(NEW_BID);
  const curBid = await Bid.findById(CUR_BID);

  // Self-check: refuse to touch anything unless the world is exactly as expected.
  assert(auction, 'auction not found');
  assert.strictEqual(auction.status, AUCTION_STATUS.PAYMENT_PENDING, `status is ${auction.status}, not PAYMENT_PENDING (already paid/changed?)`);
  assert.strictEqual(String(auction.winnerId), CUR_WINNER, `current winner is ${auction.winnerId}, not the expected ₹39,000 holder`);
  assert(newBid && String(newBid.auctionId) === AUCTION_ID, 'new bid not on this auction');
  assert.strictEqual(String(newBid.bidderId), NEW_BIDDER, 'new bid bidder mismatch');
  assert.strictEqual(newBid.amountPaise, PRICE, `new bid amount is ${newBid.amountPaise}, not ${PRICE}`);
  assert(curBid && String(curBid.bidderId) === CUR_WINNER, 'current winning bid mismatch');

  const windowHours = await settingsService.get(SETTING_KEYS.AUCTION_PAYMENT_WINDOW_HOURS);
  const now = new Date();
  const newDueAt = new Date(now.getTime() + windowHours * 60 * 60 * 1000);
  const label = `${auction.device?.brand || ''} ${auction.device?.model || ''}`.trim() || 'the device';

  if (!COMMIT) {
    console.log('*** DRY RUN — nothing written *** (pass --commit to write)');
    console.log(`WOULD RE-AWARD ${label}: ${CUR_WINNER} (₹39,000) -> vikS ${NEW_BIDDER} @ ${rupees(PRICE)}, ${windowHours}h window, second-chance push`);
    await mongoose.disconnect();
    return;
  }

  // Guarded claim: only fires if the auction is still exactly as asserted above.
  const claimed = await Auction.findOneAndUpdate(
    { _id: AUCTION_ID, status: AUCTION_STATUS.PAYMENT_PENDING, winnerId: CUR_WINNER },
    {
      $set: { winnerId: NEW_BIDDER, winningBidId: NEW_BID, salePricePaise: PRICE, paymentDueAt: newDueAt },
      $pull: { passedBidderIds: NEW_BIDDER }, // so the cascade no longer skips them
    },
    { new: true }
  );
  assert(claimed, 'auction changed under us; nothing written');

  await Bid.updateOne({ _id: CUR_BID }, { status: BID_STATUS.LOST });
  await Bid.updateOne({ _id: NEW_BID }, { status: BID_STATUS.WON });

  const note = await notificationService.notifyUser(NEW_BIDDER, {
    title: 'The device is yours if you want it',
    body: `The winning bidder for ${label} did not pay, so it is offered to you at your bid of ${rupees(PRICE)}. Pay within ${windowHours} hours to claim it.`,
    type: NOTIFICATION_TYPE.AUCTION,
    data: {
      auctionId: AUCTION_ID,
      outcome: BID_STATUS.WON,
      secondChance: 'true',
      amountPaise: String(PRICE),
      paymentDueAt: newDueAt.toISOString(),
    },
  });

  // Self-check: confirm the end state is what we intended.
  const after = await Auction.findById(AUCTION_ID).lean();
  const nBid = await Bid.findById(NEW_BID).lean();
  const cBid = await Bid.findById(CUR_BID).lean();
  assert.strictEqual(String(after.winnerId), NEW_BIDDER);
  assert.strictEqual(after.salePricePaise, PRICE);
  assert.strictEqual(nBid.status, BID_STATUS.WON);
  assert.strictEqual(cBid.status, BID_STATUS.LOST);

  console.log('RE-AWARDED', label);
  console.log('  winner    =', String(after.winnerId), rupees(after.salePricePaise));
  console.log('  paymentDue=', after.paymentDueAt.toISOString(), `(${windowHours}h)`);
  console.log('  bids      = new', nBid.status, '/ old', cBid.status);
  console.log('  push      =', note.pushed ? 'delivered' : `NOT delivered (${note.pushError || 'no active device token'}); inbox row ${note._id} created`);

  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
