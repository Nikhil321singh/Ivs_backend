/* Read-only: a user's token (wallet) history. Finds the user by name/company
 * (or pass a userId), prints balance + every wallet transaction.
 * Usage: node scripts/_token-history.js "Pradhan" */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const User = require('../src/models/User.model');
const WalletTransaction = require('../src/models/WalletTransaction.model');
const IST = (d) => (d ? new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') : '—');

(async () => {
  const term = process.argv.slice(2).join(' ').trim();
  if (!term) { console.error('usage: node scripts/_token-history.js "<name or userId>"'); process.exit(1); }
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}\n`);

  let users;
  if (/^[0-9a-f]{24}$/i.test(term)) users = [await User.findById(term).lean()].filter(Boolean);
  else users = await User.find({ $or: [{ name: new RegExp(term, 'i') }, { companyName: new RegExp(term, 'i') }] }).lean();

  if (!users.length) { console.log(`no user matching "${term}"`); return mongoose.disconnect(); }

  for (const u of users) {
    const bal = u.walletBalance ?? u.tokens ?? u.tokenBalance ?? '?';
    console.log(`USER [${u._id}] ${u.companyName || u.name || '(no name)'} | ${u.countryCode || ''}${u.mobile || ''} | type=${u.userType} | balance=${bal} tokens`);
    const txns = await WalletTransaction.find({ userId: u._id }).sort({ createdAt: 1 }).lean();
    console.log(`  ${txns.length} wallet txn(s):`);
    let running = 0;
    for (const t of txns) {
      const signed = t.type === 'DEBIT' ? -Math.abs(t.amount) : Math.abs(t.amount);
      running += signed;
      console.log(`   ${IST(t.createdAt)}  ${String(t.type).padEnd(6)} ${String(signed > 0 ? '+' + signed : signed).padEnd(7)} ${String(t.reason || '').padEnd(16)} ref=${t.referenceType || ''}/${t.referenceId || ''} bal≈${running}  [${t._id}]`);
    }
    console.log('');
  }
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
