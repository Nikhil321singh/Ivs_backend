/* One-off: reverse a manual (off-platform) buy-now settlement and return the
 * phone to a clean DRAFT. Deletes the manual payment + the auction's orders and
 * bids, and resets the auction (status DRAFT, all won/cached fields cleared).
 *
 * SAFETY: dry-run by default; --commit to write. Refuses unless
 *   - the auction is SOLD to --buyer,
 *   - its attached payment is OUR manual one (razorpayPaymentId === --txn, not a
 *     real `pay_...` gateway charge), and
 *   - no OTHER buyer has a PAID payment on it.
 * Run from repo root (.env target).
 *
 * Usage: node scripts/_undo-buynow-draft.js --imei 355476620719362 \
 *          --buyer 6a7da994d45d51f693f0584c --txn Y2M1343903552803721216 [--commit]
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const Bid = require('../src/models/Bid.model');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');
const { PAYMENT_STATUS } = require('../src/constants/walletEnums');

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i !== -1 ? process.argv[i + 1] : null; };
const COMMIT = process.argv.includes('--commit');
const IMEI = arg('imei');
const BUYER = arg('buyer');
const TXN = arg('txn');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  if (!IMEI || !BUYER || !TXN) { console.error('need --imei --buyer --txn'); process.exit(1); }
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}  ${COMMIT ? '*** COMMIT ***' : '*** DRY RUN ***'}`);

  const a = await Auction.findOne({ 'device.imei': IMEI }).lean();
  if (!a) throw new Error(`no auction for imei ${IMEI}`);
  const label = `${a.device.brand} ${a.device.model} (${IMEI}) [${a._id}]`;
  if (a.status !== AUCTION_STATUS.SOLD) throw new Error(`status=${a.status}, not SOLD — refusing`);
  if (String(a.winnerId) !== BUYER) throw new Error(`winner is ${a.winnerId}, not ${BUYER} — refusing`);

  const pay = await Payment.findById(a.paymentId).lean();
  if (!pay) throw new Error('attached payment not found');
  if (pay.razorpayPaymentId !== TXN) throw new Error(`attached payment ref ${pay.razorpayPaymentId} != ${TXN} — refusing`);
  if (/^pay_/.test(pay.razorpayPaymentId || '')) throw new Error('attached payment is a real Razorpay charge — refusing');

  const otherPaid = await Payment.countDocuments({ auctionId: a._id, status: PAYMENT_STATUS.PAID, _id: { $ne: pay._id } });
  if (otherPaid > 0) throw new Error(`${otherPaid} other PAID payment(s) on this auction — refusing`);

  const [orders, pays, bids] = await Promise.all([
    Order.countDocuments({ auctionId: a._id }),
    Payment.countDocuments({ auctionId: a._id }),
    Bid.countDocuments({ auctionId: a._id }),
  ]);
  console.log(`\n${label}  status=${a.status} sale=${r(a.salePricePaise)}`);
  console.log(`would delete: ${pays} payment(s), ${orders} order(s), ${bids} bid(s); reset -> DRAFT`);

  if (!COMMIT) { await mongoose.disconnect(); return; }

  await Payment.deleteMany({ auctionId: a._id });
  await Order.deleteMany({ auctionId: a._id });
  await Bid.deleteMany({ auctionId: a._id });
  const updated = await Auction.findOneAndUpdate(
    { _id: a._id, status: AUCTION_STATUS.SOLD },
    { $set: { status: AUCTION_STATUS.DRAFT, bidCount: 0, passedBidderIds: [], buyNowReservation: false },
      $unset: { winnerId: '', winningBidId: '', salePricePaise: '', soldAt: '', paymentId: '', paymentDueAt: '',
                currentBidId: '', currentBidderId: '', currentBidPaise: '' } },
    { new: true }
  );
  if (!updated) throw new Error('auction changed under us — payment/orders deleted but status not reset; inspect manually');

  const [ro, rp, rb] = await Promise.all([
    Order.countDocuments({ auctionId: a._id }), Payment.countDocuments({ auctionId: a._id }), Bid.countDocuments({ auctionId: a._id }),
  ]);
  console.log(`\nDONE. status=${updated.status} winnerId=${updated.winnerId} | remaining order/pay/bid = ${ro}/${rp}/${rb}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
