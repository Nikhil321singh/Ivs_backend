/* Read-only: when did the first auction payment arrive? Lists the earliest PAID
 * payments tied to an auction (purpose AUCTION or an auctionId set).
 * Usage: node scripts/_first-auction-payment.js [count]  (default 5) */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment.model');
const Auction = require('../src/models/Auction.model');
const User = require('../src/models/User.model');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));
const IST = (d) => (d ? new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' IST' : '—');

(async () => {
  const n = Math.max(1, Number(process.argv[2]) || 5);
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}\n`);

  const rows = await Payment.find({
    status: 'PAID',
    $or: [{ purpose: 'AUCTION' }, { auctionId: { $ne: null } }],
  }).sort({ createdAt: 1 }).limit(n).lean();

  if (!rows.length) { console.log('no PAID auction payments found'); return mongoose.disconnect(); }

  console.log(`First ${rows.length} auction payment(s), earliest first:\n`);
  for (const p of rows) {
    const a = p.auctionId ? await Auction.findById(p.auctionId).select('device').lean() : null;
    const u = p.userId ? await User.findById(p.userId).select('name companyName mobile').lean() : null;
    const who = u ? (u.companyName || u.name || u.mobile) : (p.userId || '—');
    const dev = a ? `${a.device.brand} ${a.device.model} (${a.device.imei})` : '—';
    console.log(`${IST(p.createdAt)}  ${r(p.amountPaise).padEnd(10)} ${String(p.notes?.method || p.notes?.source || '').padEnd(8)} buyer=${who}`);
    console.log(`   device=${dev}  ref=${p.razorpayPaymentId}  [${p._id}]`);
  }
  console.log(`\nFIRST auction payment: ${IST(rows[0].createdAt)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
