const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const imeis = process.argv.slice(2);
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));
(async () => {
  await connectDB();
  for (const imei of imeis) {
    const a = await Auction.findOne({ 'device.imei': imei }).lean();
    if (!a) { console.log(`\nNO AUCTION for imei ${imei}`); continue; }
    console.log(`\n• ${a.device.brand} ${a.device.model}  [${a._id}] status=${a.status} imei=${imei}`);
    console.log(`  winnerId=${a.winnerId} winningBidId=${a.winningBidId} salePrice=${r(a.salePricePaise)}`);
    console.log(`  cached: currentBidId=${a.currentBidId} currentBidderId=${a.currentBidderId} currentBidPaise=${r(a.currentBidPaise)} bidCount=${a.bidCount}`);
    console.log(`  endAt=${a.endAt && a.endAt.toISOString()} paymentDueAt=${a.paymentDueAt && a.paymentDueAt.toISOString()} closedAt=${a.closedAt && a.closedAt.toISOString()}`);
    console.log(`  paymentId=${a.paymentId} soldAt=${a.soldAt && a.soldAt.toISOString()} buyNowReservation=${a.buyNowReservation} passedBidderIds=${JSON.stringify(a.passedBidderIds)}`);
    const bids = await Bid.find({ auctionId: a._id }).sort({ amountPaise: -1 }).lean();
    console.log(`  ${bids.length} bid(s):`);
    bids.forEach(b => console.log(`    ${r(b.amountPaise)} ${b.status} bidder=${b.bidderId} ${b.createdAt.toISOString()} [${b._id}]`));
    const orders = await Order.find({ auctionId: a._id }).lean();
    orders.forEach(o => console.log(`  ORDER [${o._id}] buyer=${o.buyerId} ${r(o.amountPaise)} paidAt=${o.paidAt && o.paidAt.toISOString()} fulfilment=${o.fulfilmentStatus} payment=${o.paymentId}`));
    const pays = await Payment.find({ auctionId: a._id }).lean();
    pays.forEach(p => console.log(`  PAYMENT [${p._id}] ${p.status} ${r(p.amountPaise)} user=${p.userId} order=${p.razorpayOrderId} ${p.createdAt.toISOString()}`));
  }
  console.log(`\nnow=${new Date().toISOString()}`);
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
