/* One-off: settle two BUY_NOW_RESERVED Samsung devices as SOLD to Shakti
   enterprises against a single ₹63,000 IMPS payment (txn Y2M1343903552803721216),
   overriding the current reservation (AV Ent.). Shakti already has an order on
   each, so we mark that order paid rather than create a duplicate.

   SAFETY: dry-run by default; --commit to write. Per device it claims the
   auction atomically (must still be BUY_NOW_RESERVED) and rolls back the
   payment it made if the claim fails. Run from repo root with MONGODB_URI set
   to the intended target. */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const Bid = require('../src/models/Bid.model');
const User = require('../src/models/User.model');

const COMMIT = process.argv.includes('--commit');
const BUYER_ID = '6a7da994d45d51f693f0584c'; // Shakti enterprises (vendor)
const TXN = 'Y2M1343903552803721216';
const METHOD = 'IMPS';
const IMEIS = ['355476620719362', '354267931717190'];
// Expected price per IMEI (paise) — refuse to sell at anything else, since these
// auctions have gone LIVE again and buyNow could differ from the agreed figure.
const EXPECTED = { '355476620719362': 3000000, '354267931717190': 3300000 };
const SELLABLE = ['BUY_NOW_RESERVED', 'LIVE'];
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name}  ${COMMIT ? '*** COMMIT ***' : '*** DRY RUN ***'}`);
  const buyer = await User.findById(BUYER_ID).select('name companyName mobile').lean();
  if (!buyer) throw new Error('buyer not found');
  console.log(`buyer: ${buyer.companyName || buyer.name} (${buyer.mobile})  txn=${TXN} (${METHOD})\n`);

  const ts = new Date();
  let total = 0;

  for (const imei of IMEIS) {
    const a = await Auction.findOne({ 'device.imei': imei }).lean();
    if (!a) { console.log(`SKIP ${imei}: no auction`); continue; }
    const label = `${a.device.brand} ${a.device.model} (${imei})`;
    if (!SELLABLE.includes(a.status)) { console.log(`SKIP ${label}: status=${a.status}, not sellable`); continue; }
    const amount = a.salePricePaise ?? a.buyNowPricePaise;
    if (!amount) { console.log(`SKIP ${label}: no sale price`); continue; }
    if (EXPECTED[imei] && amount !== EXPECTED[imei]) {
      console.log(`SKIP ${label}: price ${r(amount)} != expected ${r(EXPECTED[imei])} — refusing`); continue;
    }
    const liveBids = await Bid.countDocuments({ auctionId: a._id, status: { $in: ['HIGHEST', 'OUTBID'] } });

    if (!COMMIT) {
      total += amount;
      console.log(`WOULD SELL ${label} ${r(amount)} [status=${a.status}, ${liveBids} live bid(s), holder=${a.winnerId || '—'}] -> SOLD to ${buyer.companyName || buyer.name}`);
      continue;
    }

    const suffix = String(a._id).slice(-8);
    const payment = await Payment.create({
      userId: BUYER_ID,
      razorpayOrderId: `IMPS-${TXN}-${suffix}`,
      razorpayPaymentId: TXN,
      razorpaySignature: null,
      amountPaise: amount,
      currency: 'INR',
      purpose: 'AUCTION',
      auctionId: a._id,
      status: 'PAID',
      notes: { source: 'BUY_NOW', method: METHOD, manualPaymentRef: TXN, manuallyMarkedPaidAt: ts, reassignedFrom: String(a.winnerId) },
    });

    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: a.status }, // atomic: only fires if still in the status we read
      { $set: { status: 'SOLD', winnerId: BUYER_ID, winningBidId: null, salePricePaise: amount, soldAt: ts, paymentId: payment._id, paymentDueAt: null, buyNowReservation: false } },
      { new: true }
    );
    if (!claimed) {
      await Payment.deleteOne({ _id: payment._id });
      console.log(`SKIP ${label}: status changed under us (rolled back)`);
      continue;
    }

    // Mark Shakti's existing order paid; create one only if none exists.
    let order = await Order.findOne({ auctionId: a._id, buyerId: BUYER_ID });
    if (order) {
      order.amountPaise = amount;
      order.source = 'BUY_NOW';
      order.paymentId = payment._id;
      order.paidAt = ts;
      await order.save();
    } else {
      order = await Order.create({ auctionId: a._id, buyerId: BUYER_ID, sellerId: a.sellerId, sellerType: a.sellerType, source: 'BUY_NOW', amountPaise: amount, bidId: null, paymentId: payment._id, paidAt: ts, shippingAddress: null });
    }

    // Any live bids lose — the device went to an instant buyer.
    await Bid.updateMany({ auctionId: a._id, status: { $in: ['HIGHEST', 'OUTBID'] } }, { status: 'LOST' });

    total += amount;
    console.log(`SOLD ${label} ${r(amount)} | order=${order._id} | payment=${payment._id}`);
  }

  console.log(`\nTOTAL ${COMMIT ? 'recorded' : 'that would be recorded'}: ${r(total)}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
