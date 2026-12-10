/* Read-only: find a customer by mobile and list every auction tied to them
   (reserved / won / ordered) plus their orders & payments, to map off-platform
   settlements. Run: node scripts/_customer-buynow-state.js 9520554904 */
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const User = require('../src/models/User.model');

const mobile = (process.argv[2] || '').replace(/^(\+?91)/, '');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  await connectDB();
  const u = await User.findOne({ mobile: new RegExp(mobile + '$') }).lean();
  if (!u) { console.log(`no user for mobile ${mobile}`); return mongoose.disconnect(); }
  console.log(`user: ${u.name || u.companyName || '—'}  mobile=${u.mobile}  [${u._id}]\n`);

  const auctions = await Auction.find({ winnerId: u._id }).sort({ updatedAt: -1 }).lean();
  console.log(`${auctions.length} auction(s) with this user as winner:`);
  for (const a of auctions) {
    console.log(`  ${a.device.imei}  ${a.status}  ${a.device.brand} ${a.device.model}  buyNow=${r(a.buyNowPricePaise)} sale=${r(a.salePricePaise)}  [${a._id}]`);
  }

  const orders = await Order.find({ buyerId: u._id }).sort({ createdAt: -1 }).lean();
  console.log(`\n${orders.length} order(s):`);
  for (const o of orders) {
    console.log(`  [${o._id}] ${r(o.amountPaise)} ${o.source} paidAt=${o.paidAt ? o.paidAt.toISOString() : '—'} fulfil=${o.fulfilmentStatus} auction=${o.auctionId}`);
  }

  const pays = await Payment.find({ userId: u._id }).sort({ createdAt: -1 }).lean();
  console.log(`\n${pays.length} payment(s):`);
  for (const p of pays) {
    console.log(`  [${p.razorpayOrderId || p.razorpayPaymentId}] ${p.status} ${r(p.amountPaise)} auction=${p.auctionId} ${p.createdAt.toISOString()}`);
  }
  await mongoose.disconnect();
})().catch((e) => { console.error(e.message); process.exit(1); });
