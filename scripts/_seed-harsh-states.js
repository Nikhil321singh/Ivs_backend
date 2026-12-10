/* Seed the harsh test DB with one auction in EVERY lifecycle state:
   DRAFT, SCHEDULED, LIVE, BUY_NOW_RESERVED, ENDED_NO_BIDS, PAYMENT_PENDING,
   SOLD, PAYMENT_EXPIRED, CANCELLED — with the bids/orders/payments each state
   implies. Idempotent via an IMEI prefix marker.
   Run: node scripts/_seed-harsh-states.js */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const User = require('../src/models/User.model');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS, BID_STATUS, ORDER_SOURCE } = require('../src/constants/auctionEnums');

const PREFIX = '9009000000'; // 10-digit marker prefix for this seed's IMEIs
const h = (n) => new Date(Date.now() + n * 3600 * 1000);
const photos = [{ url: 'https://example.test/p.jpg', publicId: 'auctions/p.jpg' }];

const mkUser = async (mobile, extra = {}) =>
  User.findOneAndUpdate(
    { mobile },
    { mobile, countryCode: '+91', isMobileVerified: true, ...extra },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

const mkAuction = (sellerId, imeiTail, over = {}) =>
  Auction.create({
    sellerId,
    sellerType: 'PLATFORM',
    status: AUCTION_STATUS.LIVE,
    device: { brand: 'Apple', model: 'iPhone 13', storageGb: 128, color: 'Midnight', imei: PREFIX + imeiTail },
    condition: 'B',
    photos,
    startPricePaise: 1000000,
    bidIncrementPaise: 50000,
    buyNowPricePaise: 2500000,
    startAt: h(-1),
    endAt: h(1),
    originalEndAt: h(1),
    ...over,
  });

// A Payment + Order the same shape buy-now / auction-win writes. status PAID
// with paidAt, or CREATED (unpaid) for an in-flight reservation.
const mkSale = async (auction, buyer, { amountPaise, ref, source, paid }) => {
  const payment = await Payment.create({
    userId: buyer._id,
    razorpayOrderId: ref,
    razorpayPaymentId: paid ? ref : null,
    amountPaise,
    purpose: 'AUCTION',
    auctionId: auction._id,
    status: paid ? 'PAID' : 'CREATED',
    notes: { source: 'SEED' },
  });
  await Order.create({
    auctionId: auction._id,
    buyerId: buyer._id,
    sellerId: auction.sellerId,
    sellerType: auction.sellerType,
    source,
    amountPaise,
    paymentId: payment._id,
    paidAt: paid ? new Date() : null,
  });
  return payment;
};

(async () => {
  await mongoose.connect(env.mongodbUri);
  console.log('seeding into db:', mongoose.connection.name);

  // Wipe any previous run of this seed.
  const prev = await Auction.find({ 'device.imei': new RegExp('^' + PREFIX) }).select('_id').lean();
  const prevIds = prev.map((a) => a._id);
  await Bid.deleteMany({ auctionId: { $in: prevIds } });
  await Order.deleteMany({ auctionId: { $in: prevIds } });
  await Payment.deleteMany({ auctionId: { $in: prevIds } });
  await Auction.deleteMany({ _id: { $in: prevIds } });

  const seller = await mkUser('9008000001', { name: 'Harsh Seller', kycCompleted: true });
  const buyer = await mkUser('9008000002', { name: 'Buyer One', kycCompleted: true });
  const rival = await mkUser('9008000003', { name: 'Rival Two', kycCompleted: true });

  const out = [];

  // LIVE — edit listing
  const live = await mkAuction(seller._id, '01');
  out.push(['LIVE (edit listing)', live]);

  // PAYMENT_PENDING with a runner-up — reopen window / pass to next / NEFT win
  const pending = await mkAuction(seller._id, '02', {
    status: AUCTION_STATUS.PAYMENT_PENDING,
    endAt: h(-2),
    closedAt: h(-2),
    paymentDueAt: h(20),
  });
  const winBid = await Bid.create({ auctionId: pending._id, bidderId: buyer._id, amountPaise: 2000000, status: BID_STATUS.WON });
  await Bid.create({ auctionId: pending._id, bidderId: rival._id, amountPaise: 1800000, status: BID_STATUS.LOST });
  await Auction.updateOne(
    { _id: pending._id },
    { $set: { winnerId: buyer._id, winningBidId: winBid._id, salePricePaise: 2000000, currentBidId: winBid._id, currentBidderId: buyer._id, currentBidPaise: 2000000 } }
  );
  out.push(['PAYMENT_PENDING (reopen / pass / NEFT win)', pending]);

  // PAYMENT_EXPIRED — restore the lapsed top bidder
  const expired = await mkAuction(seller._id, '03', {
    status: AUCTION_STATUS.PAYMENT_EXPIRED,
    endAt: h(-30),
    closedAt: h(-30),
  });
  const topBid = await Bid.create({ auctionId: expired._id, bidderId: buyer._id, amountPaise: 2100000, status: BID_STATUS.EXPIRED });
  await Auction.updateOne(
    { _id: expired._id },
    { $set: { currentBidId: topBid._id, currentBidderId: buyer._id, currentBidPaise: 2100000, passedBidderIds: [buyer._id] } }
  );
  out.push(['PAYMENT_EXPIRED (restore bidder window)', expired]);

  // SCHEDULED — buy-now off-platform (NEFT buy-now)
  const scheduled = await mkAuction(seller._id, '04', { status: AUCTION_STATUS.SCHEDULED, startAt: h(2), endAt: h(26), originalEndAt: h(26) });
  out.push(['SCHEDULED (NEFT buy-now)', scheduled]);

  // DRAFT — buy-now off-platform + edit draft
  const draft = await mkAuction(seller._id, '05', { status: AUCTION_STATUS.DRAFT });
  out.push(['DRAFT (NEFT buy-now / edit draft)', draft]);

  // ENDED_NO_BIDS — closed with nobody having bid
  const noBids = await mkAuction(seller._id, '06', {
    status: AUCTION_STATUS.ENDED_NO_BIDS,
    endAt: h(-3),
    closedAt: h(-3),
  });
  out.push(['ENDED_NO_BIDS', noBids]);

  // SOLD — auction won and paid (bid WON + PAID payment + paid order)
  const sold = await mkAuction(seller._id, '07', {
    status: AUCTION_STATUS.SOLD,
    endAt: h(-5),
    closedAt: h(-5),
    soldAt: h(-4),
  });
  const soldBid = await Bid.create({ auctionId: sold._id, bidderId: buyer._id, amountPaise: 2200000, status: BID_STATUS.WON });
  const soldPay = await mkSale(sold, buyer, { amountPaise: 2200000, ref: 'SEED-SOLD-' + String(sold._id).slice(-6), source: ORDER_SOURCE.AUCTION_WIN, paid: true });
  await Auction.updateOne(
    { _id: sold._id },
    { $set: { winnerId: buyer._id, winningBidId: soldBid._id, salePricePaise: 2200000, currentBidId: soldBid._id, currentBidderId: buyer._id, currentBidPaise: 2200000, paymentId: soldPay._id } }
  );
  out.push(['SOLD', sold]);

  // BUY_NOW_RESERVED — buyer clicked Buy Now, paying now (CREATED payment,
  // reservation window still open so the sweeper leaves it alone)
  const reserved = await mkAuction(seller._id, '08', {
    status: AUCTION_STATUS.BUY_NOW_RESERVED,
    buyNowReservation: true,
    winnerId: buyer._id,
    salePricePaise: 2500000,
    paymentDueAt: h(1),
  });
  await mkSale(reserved, buyer, { amountPaise: 2500000, ref: 'SEED-RSV-' + String(reserved._id).slice(-6), source: ORDER_SOURCE.BUY_NOW, paid: false });
  out.push(['BUY_NOW_RESERVED', reserved]);

  // CANCELLED — pulled by seller/admin before any bid
  const cancelled = await mkAuction(seller._id, '09', {
    status: AUCTION_STATUS.CANCELLED,
    closedAt: h(-6),
  });
  out.push(['CANCELLED', cancelled]);

  console.log('\nbuyer mobile for NEFT buy-now:', buyer.mobile, '(' + buyer.name + ')');
  console.log('\nseeded auctions:');
  for (const [label, a] of out) {
    console.log(`  ${label}\n    id=${a._id}  imei=${a.device.imei}  status=${a.status}`);
  }

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
