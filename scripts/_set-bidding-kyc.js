/* Set a user's bidding-KYC status, keeping the BiddingKyc record and the
   denormalized User.biddingKycStatus in sync. Dry-run by default; --commit to write.
   Run: node scripts/_set-bidding-kyc.js <mobile> <pending|approved|rejected> [--commit] */
const assert = require('assert');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const User = require('../src/models/User.model');
const BiddingKyc = require('../src/models/BiddingKyc.model');
const { BIDDING_KYC_STATUS } = require('../src/models/BiddingKyc.model');

const MOBILE = (process.argv[2] || '').replace(/^\+?91/, '');
const STATUS = process.argv[3];
const COMMIT = process.argv.includes('--commit');

(async () => {
  assert(/^\d{10}$/.test(MOBILE), 'pass a 10-digit mobile');
  assert(Object.values(BIDDING_KYC_STATUS).includes(STATUS), `status must be one of ${Object.values(BIDDING_KYC_STATUS).join('/')}`);
  await connectDB();

  const u = await User.findOne({ mobile: new RegExp(MOBILE + '$') });
  assert(u, `no user for mobile ${MOBILE}`);
  const b = await BiddingKyc.findOne({ userId: u._id });
  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN ***'}`);
  console.log(`${u.name || '-'} (${u.mobile}) [${u._id}]`);
  console.log(`  User.biddingKycStatus: ${u.biddingKycStatus} -> ${STATUS}`);
  console.log(`  BiddingKyc.status:     ${b ? b.status : '(no record)'} -> ${STATUS}`);

  if (!COMMIT) { await mongoose.disconnect(); return; }

  u.biddingKycStatus = STATUS;
  await u.save();
  if (b) { b.status = STATUS; await b.save(); }

  const after = await User.findById(u._id).lean();
  assert.strictEqual(after.biddingKycStatus, STATUS);
  console.log(`DONE. biddingKycStatus=${after.biddingKycStatus}${b ? `, BiddingKyc.status=${(await BiddingKyc.findById(b._id).lean()).status}` : ''}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
