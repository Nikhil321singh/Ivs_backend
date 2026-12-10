/* ===========================================================================
 * Buy-now a set of DRAFT platform listings off-platform (bank/UPI paid) — same
 * shape the app's Buy Now flow writes: a PAID Payment + a BUY_NOW Order + the
 * Auction flipped to SOLD (winner = buyer) at its buyNow price.
 *
 * Two payment references: most devices against --neft-ref, and the single
 * device whose IMEI is --paytm-imei against --paytm-ref. Each Payment stores
 * its bank reference in razorpayPaymentId (shown on the admin Payments page)
 * and notes.manualPaymentRef, so the two bank totals reconcile per reference.
 *
 * SAFETY: dry-run by default — prints what it WOULD do and writes nothing.
 *         Pass --commit to write. Idempotent: skips any auction not still DRAFT
 *         or that already has an order, and rolls back the payment+order it just
 *         made if the auction can't be claimed.
 *
 * Usage:
 *   node scripts/buy-now-drafts.js --buyer 9140812339 \
 *     --neft-ref PUNBO26322652557 --paytm-ref 220885786475 \
 *     --paytm-imei 359245674710676 \
 *     --imeis 357818706537226,359245674710676,...   # add --commit to write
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
const NEFT_REF = arg('neft-ref');
const PAYTM_REF = arg('paytm-ref');
const PAYTM_IMEI = arg('paytm-imei');
const METHOD = arg('method', 'NEFT'); // label for non-paytm payments (e.g. PHONEPE)
const IMEIS = (arg('imeis') || '').split(',').map((s) => s.trim()).filter(Boolean);

const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  if (!BUYER_MOBILE || !NEFT_REF || !IMEIS.length) {
    console.error('Required: --buyer <mobile> --neft-ref <ref> --imeis <csv>  (optional --paytm-ref, --paytm-imei, --commit)');
    process.exit(1);
  }
  await mongoose.connect(env.mongodbUri);
  const ts = new Date();
  const buyer = await User.findOne({ mobile: BUYER_MOBILE }).select('name _id userType').lean();
  if (!buyer) throw new Error(`buyer ${BUYER_MOBILE} not found`);

  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}`);
  console.log(`buyer=${buyer.name || '(no name)'} ${buyer._id} (${buyer.userType}) | ts=${ts.toISOString()}`);
  console.log(`NEFT ref=${NEFT_REF} | Paytm ref=${PAYTM_REF || '—'} on IMEI ${PAYTM_IMEI || '—'}\n`);

  const perRef = {};
  for (const imei of IMEIS) {
    const a = await Auction.findOne({ 'device.imei': imei, status: 'DRAFT' }).lean();
    if (!a) { console.log(`SKIP ${imei}: no DRAFT auction`); continue; }
    const label = `${a.device.brand} ${a.device.model} (${imei})`;
    const existing = await Order.findOne({ auctionId: a._id }).lean();
    if (existing) { console.log(`SKIP ${label}: already has order ${existing._id}`); continue; }
    const amount = a.buyNowPricePaise;
    if (!amount || amount <= 0) { console.log(`SKIP ${label}: no buyNow price`); continue; }

    const usePaytm = PAYTM_IMEI && imei === PAYTM_IMEI;
    const ref = usePaytm ? PAYTM_REF : NEFT_REF;
    const method = usePaytm ? 'PAYTM' : METHOD;
    const suffix = String(a._id).slice(-6);
    perRef[ref] = (perRef[ref] || 0) + amount;

    if (!COMMIT) {
      console.log(`WOULD BUY ${label} ${r(amount)} -> SOLD (${method} ${ref})`);
      continue;
    }

    const payment = await Payment.create({
      userId: buyer._id,
      razorpayOrderId: `${method}-${ref}-${suffix}`,
      razorpayPaymentId: ref,
      razorpaySignature: null,
      amountPaise: amount,
      currency: 'INR',
      purpose: 'AUCTION',
      auctionId: a._id,
      status: 'PAID',
      notes: { source: 'BUY_NOW', method, manualPaymentRef: ref, manuallyMarkedPaidAt: ts },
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
      { _id: a._id, status: 'DRAFT' },
      { $set: { status: 'SOLD', winnerId: buyer._id, winningBidId: null,
                salePricePaise: amount, soldAt: ts, paymentId: payment._id, paymentDueAt: null } },
      { new: true }
    );
    if (!claimed) {
      await Order.deleteOne({ _id: order._id });
      await Payment.deleteOne({ _id: payment._id });
      console.log(`SKIP ${label}: auction no longer DRAFT (rolled back)`);
      continue;
    }
    console.log(`SOLD ${label} ${r(amount)} (${method}) | order=${order._id} | payment=${payment._id}`);
  }

  console.log('\n--- per-reference total ---');
  let grand = 0;
  for (const [ref, sum] of Object.entries(perRef)) { console.log(`  ${ref}: ${r(sum)}`); grand += sum; }
  console.log(`  GRAND TOTAL ${COMMIT ? 'recorded' : 'that would be recorded'}: ${r(grand)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
