const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const id = process.argv[2];
const rupees = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));
(async () => {
  await connectDB();
  const a = await Auction.findById(id).lean();
  if (!a) { console.log('NO AUCTION with id ' + id); return mongoose.disconnect(); }
  console.log(`\n• ${a.device.brand} ${a.device.model}  [${a._id}]  status=${a.status}`);
  console.log(`  imei=${a.device.imei}  sellerType=${a.sellerType}`);
  console.log(`  winnerId=${a.winnerId}  winningBidId=${a.winningBidId}`);
  console.log(`  salePrice=${rupees(a.salePricePaise)}  currentBid=${rupees(a.currentBidPaise)}  bidCount=${a.bidCount}`);
  console.log(`  endAt=${a.endAt ? a.endAt.toISOString() : '—'}`);
  console.log(`  paymentDueAt=${a.paymentDueAt ? a.paymentDueAt.toISOString() : '—'}`);
  console.log(`  now=${new Date().toISOString()}`);
  console.log(`  paymentId=${a.paymentId}  soldAt=${a.soldAt ? a.soldAt.toISOString() : '—'}`);
  const bids = await Bid.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean();
  console.log(`  ${bids.length} bid(s), newest first:`);
  bids.forEach(b => console.log(`    ${rupees(b.amountPaise)}  ${b.status}  bidder=${b.bidderId}  ${b.createdAt.toISOString()}  [${b._id}]`));
  const orders = await Order.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean();
  orders.forEach(o => console.log(`  ORDER [${o._id}] buyer=${o.buyerId} amount=${rupees(o.amountPaise)} paidAt=${o.paidAt ? o.paidAt.toISOString() : '—'} fulfilment=${o.fulfilmentStatus}`));
  const pays = await Payment.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean();
  pays.forEach(p => console.log(`  PAYMENT [${p.razorpayOrderId}] ${p.status} amount=${rupees(p.amountPaise)} user=${p.userId} ${p.createdAt.toISOString()}`));
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
