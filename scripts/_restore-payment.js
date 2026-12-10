/* One-off write: re-open the winner's payment on a PAYMENT_EXPIRED auction.
   Reverses auctionCloser.passOfferDown — restores the top-of-book bidder as
   winner in PAYMENT_PENDING with a fresh window. Idempotent: no-op unless the
   auction is still PAYMENT_EXPIRED. */
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const settingsService = require('../src/services/settings.service');
const { SETTING_KEYS } = require('../src/constants/settings');
const { AUCTION_STATUS, BID_STATUS } = require('../src/constants/auctionEnums');

const ID = '6aed78c2835f978854ca0b49';

(async () => {
  await connectDB();
  const now = new Date();
  const hours = await settingsService.get(SETTING_KEYS.AUCTION_PAYMENT_WINDOW_HOURS);

  const a = await Auction.findById(ID).lean();
  if (!a) { console.log('NO AUCTION'); return mongoose.disconnect(); }
  if (!a.currentBidderId || !a.currentBidId || !a.currentBidPaise) {
    console.log('ABORT: top-of-book cache missing, cannot restore winner safely.');
    return mongoose.disconnect();
  }

  const claimed = await Auction.findOneAndUpdate(
    { _id: ID, status: AUCTION_STATUS.PAYMENT_EXPIRED },
    {
      $set: {
        status: AUCTION_STATUS.PAYMENT_PENDING,
        winnerId: a.currentBidderId,
        winningBidId: a.currentBidId,
        salePricePaise: a.currentBidPaise,
        paymentDueAt: new Date(now.getTime() + hours * 60 * 60 * 1000),
      },
      $pull: { passedBidderIds: a.currentBidderId },
    },
    { new: true }
  );

  if (!claimed) { console.log('NO-OP: auction not in PAYMENT_EXPIRED (status=' + a.status + ')'); return mongoose.disconnect(); }

  await Bid.updateOne({ _id: a.currentBidId }, { status: BID_STATUS.WON });

  console.log('RESTORED:');
  console.log('  status=' + claimed.status);
  console.log('  winnerId=' + claimed.winnerId);
  console.log('  winningBidId=' + claimed.winningBidId);
  console.log('  salePricePaise=' + claimed.salePricePaise + ' (₹' + (claimed.salePricePaise / 100).toLocaleString('en-IN') + ')');
  console.log('  paymentDueAt=' + claimed.paymentDueAt.toISOString() + ' (' + hours + 'h window)');
  console.log('  bid ' + a.currentBidId + ' -> WON');
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
