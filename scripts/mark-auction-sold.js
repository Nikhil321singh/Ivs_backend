/* ===========================================================================
 * Mark WON (PAYMENT_PENDING) auction listings as SOLD against an off-platform
 * (NEFT / IMPS / manual bank) payment — the same shape the app's auction-win
 * payment flow writes, and matching the NEFT rows already recorded for this
 * buyer (razorpayOrderId = NEFT-<ref>-<suffix>, razorpayPaymentId = <ref>).
 *
 * For each IMEI it creates a PAID Payment + an AUCTION_WIN Order and flips the
 * Auction PAYMENT_PENDING -> SOLD, keeping the winner/winningBid/salePrice the
 * auction already decided. The bank transaction reference is stored in
 * razorpayPaymentId (what the admin Payments page shows) and notes.manualPaymentRef.
 *
 * SAFETY: dry-run by default — prints what it WOULD do and writes nothing.
 *         Pass --commit to write. Idempotent: skips any auction not still
 *         PAYMENT_PENDING or that already has an order, asserts each auction was
 *         won by --buyer, and rolls back the payment+order it just made if the
 *         auction can't be claimed.
 *
 * Usage:
 *   node scripts/mark-auction-sold.js --buyer 9868764006 --ref 2632024063126000 \
 *        --imeis 863995072299990,353370805562014
 *   # add --commit to write, --method defaults to NEFT
 * ======================================================================== */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const User = require('../src/models/User.model');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const COMMIT = process.argv.includes('--commit');
const BUYER_MOBILE = arg('buyer');
const REF = arg('ref');
const METHOD = arg('method', 'NEFT');
const IMEIS = (arg('imeis') || '').split(',').map((s) => s.trim()).filter(Boolean);

const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  if (!BUYER_MOBILE || !REF || !IMEIS.length) {
    console.error('Required: --buyer <mobile> --ref <txnId> --imeis <csv>  (optional --method, --commit)');
    process.exit(1);
  }
  await mongoose.connect(env.mongodbUri);
  const ts = new Date(); // one timestamp → all marked "at the same time"
  const buyer = await User.findOne({ mobile: BUYER_MOBILE }).select('name _id').lean();
  if (!buyer) throw new Error(`buyer ${BUYER_MOBILE} not found`);

  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}`);
  console.log(`buyer=${buyer.name} ${buyer._id} | ref=${REF} (${METHOD}) | ts=${ts.toISOString()}\n`);

  let total = 0;
  for (const imei of IMEIS) {
    const a = await Auction.findOne({ 'device.imei': imei }).lean();
    if (!a) { console.log(`SKIP ${imei}: no auction`); continue; }
    const label = `${a.device.brand} ${a.device.model} (${imei})`;
    const existing = await Order.findOne({ auctionId: a._id }).lean();
    if (a.status !== 'PAYMENT_PENDING' || existing) {
      console.log(`SKIP ${label}: status=${a.status} existingOrder=${existing ? existing._id : 'none'}`);
      continue;
    }
    if (String(a.winnerId) !== String(buyer._id)) {
      console.log(`SKIP ${label}: won by ${a.winnerId}, not ${buyer._id} — refusing to reassign`);
      continue;
    }
    const amount = a.salePricePaise ?? a.currentBidPaise;
    if (!amount || amount <= 0) { console.log(`SKIP ${label}: no sale price`); continue; }
    const suffix = String(a._id).slice(-6);

    if (!COMMIT) {
      total += amount;
      console.log(`WOULD SELL ${label} ${r(amount)} -> SOLD, order+payment (razorpayPaymentId=${REF}, order=NEFT-${REF}-${suffix})`);
      continue;
    }

    const payment = await Payment.create({
      userId: buyer._id,
      razorpayOrderId: `NEFT-${REF}-${suffix}`,
      razorpayPaymentId: REF,
      razorpaySignature: null,
      amountPaise: amount,
      currency: 'INR',
      purpose: 'AUCTION',
      auctionId: a._id,
      status: 'PAID',
      notes: { source: 'AUCTION_WIN', method: METHOD, manualPaymentRef: REF, manuallyMarkedPaidAt: ts },
    });
    const order = await Order.create({
      auctionId: a._id,
      buyerId: buyer._id,
      sellerId: a.sellerId,
      sellerType: a.sellerType,
      source: 'AUCTION_WIN',
      amountPaise: amount,
      bidId: a.winningBidId,
      paymentId: payment._id,
      paidAt: ts,
      shippingAddress: null,
    });
    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: 'PAYMENT_PENDING' },
      { $set: { status: 'SOLD', soldAt: ts, paymentId: payment._id, paymentDueAt: null } },
      { new: true }
    );
    if (!claimed) {
      await Order.deleteOne({ _id: order._id });
      await Payment.deleteOne({ _id: payment._id });
      console.log(`SKIP ${label}: auction no longer PAYMENT_PENDING (rolled back)`);
      continue;
    }
    total += amount;
    console.log(`SOLD ${label} ${r(amount)} | order=${order._id} | payment=${payment._id}`);
  }
  console.log(`\nTOTAL ${COMMIT ? 'recorded' : 'that would be recorded'} this run: ${r(total)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
