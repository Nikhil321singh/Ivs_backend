/* Read-only: dump auction, bids, order & payment state for one IMEI.
   Run: node scripts/check-imei-payment.js 35265995081350 */
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');

const imei = process.argv[2] || '35265995081350';
const rupees = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  await connectDB();

  const auctions = await Auction.find({
    $or: [{ 'device.imei': imei }, { 'diagnosisReport.imei': imei }],
  }).sort({ createdAt: -1 }).lean();

  console.log(`\n${auctions.length} auction(s) for IMEI ${imei}:\n`);

  for (const a of auctions) {
    console.log(`• ${a.device.brand} ${a.device.model}  [${a._id}]  status=${a.status}`);
    console.log(`    winnerId=${a.winnerId}  winningBidId=${a.winningBidId}`);
    console.log(`    salePrice=${rupees(a.salePricePaise)}  currentBid=${rupees(a.currentBidPaise)}`);
    console.log(`    paymentDueAt=${a.paymentDueAt ? a.paymentDueAt.toISOString() : '—'}  (now=${new Date().toISOString()})`);
    console.log(`    endAt=${a.endAt ? a.endAt.toISOString() : '—'}  paymentId=${a.paymentId}`);

    const bids = await Bid.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean();
    console.log(`    ${bids.length} bid(s), newest first:`);
    for (const b of bids) {
      console.log(`      ${rupees(b.amountPaise)}  ${b.status}  bidder=${b.bidderId}  ${b.createdAt.toISOString()}  [${b._id}]`);
    }

    const orders = await Order.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean();
    for (const o of orders) {
      console.log(`    ORDER [${o._id}] buyer=${o.buyerId} amount=${rupees(o.amountPaise)} paidAt=${o.paidAt ? o.paidAt.toISOString() : '—'} fulfilment=${o.fulfilmentStatus}`);
    }
    const pays = await Payment.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean();
    for (const p of pays) {
      console.log(`    PAYMENT [${p.razorpayOrderId}] ${p.status} amount=${rupees(p.amountPaise)} ${p.createdAt.toISOString()}`);
    }
    console.log('');
  }

  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
