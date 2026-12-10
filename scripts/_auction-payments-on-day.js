/* Read-only: all auction payments on one IST calendar day.
 * Usage: node scripts/_auction-payments-on-day.js 2026-10-13 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment.model');
const Auction = require('../src/models/Auction.model');
const User = require('../src/models/User.model');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));
const IST = (d) => (d ? new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(11, 16) : '—');

(async () => {
  const day = process.argv[2] || '2026-10-13';
  // IST day -> UTC window (IST = UTC+5:30).
  const start = new Date(`${day}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 3600 * 1000);
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}  auction payments on ${day} (IST)\n`);

  const rows = await Payment.find({
    createdAt: { $gte: start, $lt: end },
    $or: [{ purpose: 'AUCTION' }, { auctionId: { $ne: null } }],
  }).sort({ createdAt: 1 }).lean();

  let paid = 0;
  const byStatus = {};
  for (const p of rows) {
    byStatus[p.status] = (byStatus[p.status] || 0) + 1;
    if (p.status === 'PAID') paid += p.amountPaise || 0;
    const a = p.auctionId ? await Auction.findById(p.auctionId).select('device').lean() : null;
    const u = p.userId ? await User.findById(p.userId).select('name companyName mobile').lean() : null;
    const who = u ? (u.companyName || u.name || u.mobile) : (p.userId || '—');
    const dev = a ? `${a.device.brand} ${a.device.model} (${a.device.imei})` : '—';
    console.log(`${IST(p.createdAt)}  ${String(p.status).padEnd(8)} ${r(p.amountPaise).padEnd(10)} ${String(p.notes?.method || p.notes?.source || '').padEnd(8)} ${who}`);
    console.log(`   ${dev}  ref=${p.razorpayPaymentId}  [${p._id}]`);
  }

  console.log(`\n${rows.length} payment(s)  ${JSON.stringify(byStatus)}`);
  console.log(`PAID total: ${r(paid)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
