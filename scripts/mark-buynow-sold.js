/* ===========================================================================
 * Mark SCHEDULED/live listings as SOLD at buy-now, against an off-platform
 * (IMPS / NEFT / manual) payment — the same shape the app's buy-now flow writes.
 *
 * For each IMEI it creates a PAID Payment + a BUY_NOW Order and flips the
 * Auction to SOLD (winner = buyer). The bank transaction reference is stored in
 * `razorpayPaymentId` (what the admin Payments page displays) AND in
 * notes.manualPaymentRef, so it is visible and auditable in the console.
 *
 * SAFETY: dry-run by default — prints what it WOULD do and writes nothing.
 *         Pass --commit to actually write. Idempotent: skips any auction that
 *         is not still SCHEDULED or already has an order, and rolls back the
 *         payment+order it just made if the auction can't be claimed.
 *
 * Usage:
 *   node scripts/mark-buynow-sold.js --buyer 8740035849 --ref HDFC74B363E28243 \
 *        --imeis 352014967498242,356182204121368,354687610701514
 *   # add --commit to write, --method NEFT to change the label (default IMPS)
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
const METHOD = arg('method', 'IMPS');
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
    if (a.status !== 'SCHEDULED' || existing) {
      console.log(`SKIP ${label}: status=${a.status} existingOrder=${existing ? existing._id : 'none'}`);
      continue;
    }
    const amount = a.buyNowPricePaise;
    const suffix = String(a._id).slice(-8);

    if (!COMMIT) {
      total += amount;
      console.log(`WOULD SELL ${label} ${r(amount)} -> SOLD, order+payment (razorpayPaymentId=${REF})`);
      continue;
    }

    const payment = await Payment.create({
      userId: buyer._id,
      razorpayOrderId: `manual_${REF}_${suffix}`,
      razorpayPaymentId: REF,
      razorpaySignature: null,
      amountPaise: amount,
      currency: 'INR',
      purpose: 'AUCTION',
      auctionId: a._id,
      status: 'PAID',
      notes: { source: 'BUY_NOW', method: METHOD, manualPaymentRef: REF, manuallyMarkedPaidAt: ts },
    });
    const order = await Order.create({
      auctionId: a._id,
      buyerId: buyer._id,
      sellerId: a.sellerId,
      sellerType: a.sellerType,
      source: 'BUY_NOW',
      amountPaise: amount,
      bidId: null,
      paymentId: payment._id,
      paidAt: ts,
      shippingAddress: null,
    });
    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: 'SCHEDULED' },
      { $set: { status: 'SOLD', winnerId: buyer._id, winningBidId: null,
                salePricePaise: amount, soldAt: ts, paymentId: payment._id, paymentDueAt: null } },
      { new: true }
    );
    if (!claimed) {
      await Order.deleteOne({ _id: order._id });
      await Payment.deleteOne({ _id: payment._id });
      console.log(`SKIP ${label}: auction no longer SCHEDULED (rolled back)`);
      continue;
    }
    total += amount;
    console.log(`SOLD ${label} ${r(amount)} | order=${order._id} | payment=${payment._id}`);
  }
  console.log(`\nTOTAL ${COMMIT ? 'recorded' : 'that would be recorded'}: ${r(total)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
