/* One-off repair. The 4 auctions below were booked via one manual NEFT entry
   (bank ref 2632024063126000): auction flipped to SOLD and Payment marked PAID,
   but the Order row — which drives fulfilment and the buyer's "My Orders" — was
   never created. This backfills each missing Order and links it to its payment,
   reusing the same service calls the normal paid-sale path uses. Idempotent.
   Targeted by auction _id so the older PAYMENT_EXPIRED dupes on the same IMEIs
   are never touched. Run: node scripts/_backfill-neft-orders.js */
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Payment = require('../src/models/Payment.model');
const Order = require('../src/models/Order.model');
const orderService = require('../src/services/order.service');
const { ORDER_SOURCE, AUCTION_STATUS } = require('../src/constants/auctionEnums');
const { PAYMENT_PURPOSE } = require('../src/constants/entitlementEnums');
const { PAYMENT_STATUS } = require('../src/constants/walletEnums');

const AUCTION_IDS = [
  '6afab7b0835f978854cfaa36', // OnePlus 12R
  '6afad1aa835f978854cfc5b6', // Galaxy S23 FE
  '6afad3e3835f978854cfc740', // Galaxy M05
  '6afadf44835f978854cfd952', // Galaxy A56 5G
];

const rupees = (p) => '₹' + (p / 100).toLocaleString('en-IN');

(async () => {
  await connectDB();

  for (const id of AUCTION_IDS) {
    const a = await Auction.findById(id).lean();
    if (!a || a.status !== AUCTION_STATUS.SOLD) {
      console.error('SKIP', id, 'not a SOLD auction');
      continue;
    }
    const pay = await Payment.findOne({
      auctionId: id,
      purpose: PAYMENT_PURPOSE.AUCTION,
      status: PAYMENT_STATUS.PAID,
    }).lean();
    if (!pay) {
      console.error('SKIP', id, 'no PAID auction payment');
      continue;
    }

    const amountPaise = a.salePricePaise ?? a.currentBidPaise;
    // No address: checkout was bypassed, so none was ever collected. The Order
    // model allows a null address (ops must add it before dispatch).
    const order = await orderService.createForAuction(a, a.winnerId, {
      source: ORDER_SOURCE.AUCTION_WIN,
      amountPaise,
      bidId: a.winningBidId,
      shippingAddress: null,
    });
    const paid = await orderService.markPaid(a._id, a.winnerId, pay._id);

    console.log(
      `${a.device.brand} ${a.device.model}  order=${order._id}  ` +
        `paidAt=${((paid || order).paidAt || '').toString()}  ${rupees(amountPaise)}`
    );
  }

  // self-check: each target auction now has exactly one order, paid, linked to
  // the payment the auction points at.
  for (const id of AUCTION_IDS) {
    const a = await Auction.findById(id).lean();
    const orders = await Order.find({ auctionId: id }).lean();
    const ok = orders.filter((o) => o.paidAt && String(o.paymentId) === String(a.paymentId));
    if (orders.length !== 1 || ok.length !== 1) {
      throw new Error(`CHECK FAILED ${id}: orders=${orders.length} paid+linked=${ok.length}`);
    }
  }
  console.log('\n✓ all 4 orders present, paid, and linked to their payment');

  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
