/* Read-only: find PAID payments that are orphaned — no userId and/or no purpose.
 * These render as "Wallet top-up / no buyer" on the statement and inflate CASH
 * totals while belonging to no customer. Usage: node scripts/_scan-orphan-payments.js */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment.model');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));
const nullish = [null, undefined];

(async () => {
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}\n`);

  const rows = await Payment.find({
    status: 'PAID',
    $or: [{ userId: { $in: nullish } }, { purpose: { $in: nullish } }],
  }).sort({ createdAt: 1 }).lean();

  let noUser = 0, noPurpose = 0, both = 0, total = 0;
  for (const p of rows) {
    const nu = nullish.includes(p.userId);
    const np = nullish.includes(p.purpose);
    if (nu) noUser++; if (np) noPurpose++; if (nu && np) both++;
    total += p.amountPaise || 0;
    const flags = [nu ? 'NO-USER' : '', np ? 'NO-PURPOSE' : ''].filter(Boolean).join('+');
    const note = typeof p.notes === 'string' ? p.notes : JSON.stringify(p.notes);
    console.log(`${p.createdAt.toISOString().slice(0, 16)}  ${r(p.amountPaise).padEnd(11)} ${flags.padEnd(18)} ref=${p.razorpayPaymentId || '—'}  [${p._id}]  notes=${note || '—'}`);
  }

  console.log(`\n${rows.length} PAID orphan payment(s). no-user=${noUser}, no-purpose=${noPurpose}, both=${both}`);
  console.log(`TOTAL amount: ${r(total)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
