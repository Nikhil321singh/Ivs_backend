/* Read-only: dump a Payment record, its owning user, and the wallet/credit
 * movement it produced. Usage: node scripts/_inspect-payment.js <paymentId> */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment.model');
const User = require('../src/models/User.model');
const WalletTransaction = require('../src/models/WalletTransaction.model');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  const id = process.argv[2];
  if (!id) { console.error('usage: node scripts/_inspect-payment.js <paymentId>'); process.exit(1); }
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}\n`);

  const p = await Payment.findById(id).lean();
  if (!p) { console.log(`no payment ${id}`); return mongoose.disconnect(); }
  console.log('PAYMENT');
  console.log(`  _id=${p._id}  ${p.status}  ${r(p.amountPaise)}  purpose=${p.purpose}`);
  console.log(`  userId=${p.userId}  auctionId=${p.auctionId}`);
  console.log(`  razorpayOrderId=${p.razorpayOrderId}`);
  console.log(`  razorpayPaymentId=${p.razorpayPaymentId}`);
  console.log(`  createdAt=${p.createdAt && p.createdAt.toISOString()}  updatedAt=${p.updatedAt && p.updatedAt.toISOString()}`);
  console.log(`  notes=${JSON.stringify(p.notes)}`);

  const u = p.userId ? await User.findById(p.userId).lean() : null;
  console.log('\nUSER');
  if (!p.userId) console.log('  (payment has NO userId)');
  else if (!u) console.log(`  MISSING — userId ${p.userId} points to no user (deleted?)`);
  else console.log(`  [${u._id}] ${u.name || '(no name)'} | company=${u.companyName || '-'} | ${u.countryCode || ''}${u.mobile || ''} | ${u.email || '-'} | type=${u.userType} | wallet tokens=${u.walletBalance ?? u.tokens ?? '?'}`);

  const txns = await WalletTransaction.find({ $or: [{ referenceId: p._id }, { 'meta.paymentId': p._id }, { paymentId: p._id }] }).lean();
  console.log(`\nWALLET TXNS referencing this payment: ${txns.length}`);
  txns.forEach((t) => console.log(`  [${t._id}] ${t.type} ${t.amount} ${t.reason} user=${t.userId} ${t.createdAt && t.createdAt.toISOString()}`));

  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
