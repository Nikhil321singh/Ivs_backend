/* One-off: reverse a manual buy-now on ONE auction row (by _id) back to DRAFT.
   Needed when an IMEI has several auction rows and the IMEI-based undo can't tell
   them apart. Deletes that row's orders/payments/bids and clears won/cached fields.
   SAFETY: dry-run default; --commit to write. Refuses unless the row is SOLD and
   its attached payment is manual (not a real pay_ gateway charge). Run from repo root. */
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
const ID = arg('id');
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  if (!ID) { console.error('need --id <auctionId>'); process.exit(1); }
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}  ${COMMIT ? '*** COMMIT ***' : '*** DRY RUN ***'}`);

  const a = await Auction.findById(ID).lean();
  if (!a) throw new Error(`no auction ${ID}`);
  const label = `${a.device.brand} ${a.device.model} (${a.device.imei}) [${a._id}]`;
  if (a.status !== AUCTION_STATUS.SOLD) throw new Error(`status=${a.status}, not SOLD — refusing`);

  const pay = a.paymentId ? await Payment.findById(a.paymentId).lean() : null;
  if (!pay) throw new Error('attached payment not found');
  if (/^pay_/.test(pay.razorpayPaymentId || '')) throw new Error('attached payment is a real Razorpay charge — refusing');
  const otherPaid = await Payment.countDocuments({ auctionId: a._id, status: PAYMENT_STATUS.PAID, _id: { $ne: pay._id } });
  if (otherPaid > 0) throw new Error(`${otherPaid} other PAID payment(s) on this row — refusing`);

  const [orders, pays, bids] = await Promise.all([
    Order.countDocuments({ auctionId: a._id }), Payment.countDocuments({ auctionId: a._id }), Bid.countDocuments({ auctionId: a._id }),
  ]);
  console.log(`\n${label}  status=${a.status} sale=${r(a.salePricePaise)} winner=${a.winnerId}`);
  console.log(`  payment [${pay.razorpayOrderId}] ref=${pay.razorpayPaymentId} ${r(pay.amountPaise)}`);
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
  if (!updated) throw new Error('row changed under us — deleted but not reset; inspect manually');
  const [ro, rp, rb] = await Promise.all([
    Order.countDocuments({ auctionId: a._id }), Payment.countDocuments({ auctionId: a._id }), Bid.countDocuments({ auctionId: a._id }),
  ]);
  console.log(`\nDONE. status=${updated.status} winnerId=${updated.winnerId} | remaining order/pay/bid = ${ro}/${rp}/${rb}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
