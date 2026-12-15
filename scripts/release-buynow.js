/* Release a stuck Buy Now reservation (BUY_NOW_RESERVED -> LIVE) for one IMEI.
 *
 *   node scripts/release-buynow.js <imei>            # dry run: report only, no writes
 *   node scripts/release-buynow.js <imei> --apply    # perform the release
 *
 * Does exactly what the sweeper's revertExpiredReservations() does (status LIVE,
 * winnerId/salePricePaise/paymentDueAt cleared), but without waiting for
 * paymentDueAt. Refuses if any money landed: a PAID Payment, a paid Order, or a
 * Razorpay order showing an authorized/captured payment. */
const axios = require('axios');
const mongoose = require('mongoose');
const env = require('../src/config/env');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const imei = process.argv[2];
const apply = process.argv.includes('--apply');
const rupees = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));
const iso = (d) => (d ? new Date(d).toISOString() : '—');

const rzpPayments = async (orderId) => {
  const { data } = await axios.get(`${env.razorpay.apiBaseUrl}/orders/${orderId}/payments`, {
    timeout: 10000, auth: { username: env.razorpay.keyId, password: env.razorpay.keySecret },
  });
  return data.items || [];
};

(async () => {
  if (!imei) throw new Error('usage: node scripts/release-buynow.js <imei> [--apply]');
  await connectDB();
  console.log(`db: ${mongoose.connection.name}   mode: ${apply ? 'APPLY' : 'dry run'}\n`);

  const auctions = await Auction.find({
    $or: [{ 'device.imei': imei }, { 'diagnosisReport.imei': imei }],
  }).sort({ createdAt: -1 });
  if (!auctions.length) throw new Error(`no auction for IMEI ${imei}`);

  const a = auctions.find((x) => x.status === AUCTION_STATUS.BUY_NOW_RESERVED);
  for (const x of auctions) console.log(`• ${x.device.brand} ${x.device.model} [${x._id}] status=${x.status}`);
  if (!a) throw new Error('none of these is BUY_NOW_RESERVED — nothing to release');

  console.log(`\nReserved auction ${a._id}`);
  console.log(`  reserved by winnerId=${a.winnerId}  price=${rupees(a.salePricePaise)}`);
  console.log(`  paymentDueAt=${iso(a.paymentDueAt)}  endAt=${iso(a.endAt)}  now=${iso(new Date())}`);
  console.log(`  bidCount=${a.bidCount}  currentBid=${rupees(a.currentBidPaise)}`);

  const [orders, payments] = await Promise.all([
    Order.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean(),
    Payment.find({ auctionId: a._id }).sort({ createdAt: -1 }).lean(),
  ]);
  const blockers = [];
  for (const o of orders) {
    console.log(`  ORDER [${o._id}] buyer=${o.buyerId} ${rupees(o.amountPaise)} paidAt=${iso(o.paidAt)} fulfilment=${o.fulfilmentStatus}`);
    if (o.paidAt) blockers.push(`order ${o._id} is paid`);
  }
  for (const p of payments) {
    console.log(`  PAYMENT [${p.razorpayOrderId}] ${p.status} ${rupees(p.amountPaise)} user=${p.userId} created=${iso(p.createdAt)}`);
    if (p.status === 'PAID') blockers.push(`payment ${p.razorpayOrderId} is PAID`);
    if (p.status === 'CREATED' && p.razorpayOrderId) {
      try {
        const items = await rzpPayments(p.razorpayOrderId);
        for (const r of items) {
          console.log(`     razorpay [${r.id}] status=${r.status} ${rupees(r.amount)} method=${r.method}`);
          if (r.status === 'captured' || r.status === 'authorized') {
            blockers.push(`razorpay ${r.id} is ${r.status} on ${p.razorpayOrderId} (money landed, webhook likely missed)`);
          }
        }
        if (!items.length) console.log('     razorpay: no payment attempts');
      } catch (e) {
        blockers.push(`could not verify razorpay order ${p.razorpayOrderId}: ${e.response?.data?.error?.description || e.message}`);
      }
    }
  }

  if (a.endAt <= new Date()) {
    blockers.push('auction endAt has passed — run `npm run auctions:sweep` instead; it reverts and closes in one go');
  }

  if (blockers.length) {
    console.log('\nREFUSING to release:');
    for (const b of blockers) console.log(`  - ${b}`);
    await mongoose.disconnect();
    process.exit(2);
  }

  console.log('\nSafe to release: no money attached. Would set status LIVE and clear winnerId/salePricePaise/paymentDueAt.');
  if (!apply) {
    console.log('Dry run — re-run with --apply to do it.');
    await mongoose.disconnect();
    return;
  }

  const released = await Auction.findOneAndUpdate(
    { _id: a._id, status: AUCTION_STATUS.BUY_NOW_RESERVED, winnerId: a.winnerId },
    { $set: { status: AUCTION_STATUS.LIVE, winnerId: null, salePricePaise: null, paymentDueAt: null } },
    { new: true }
  );
  console.log(released
    ? `\nRELEASED: ${a._id} is now ${released.status}`
    : '\nNot released: the auction changed under us (paid or already reverted). Re-run to see its state.');
  await mongoose.disconnect();
})().catch(async (e) => { console.error(e.message || e); await mongoose.disconnect().catch(() => {}); process.exit(1); });
