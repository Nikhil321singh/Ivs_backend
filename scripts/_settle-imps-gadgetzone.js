/* One-off: settle a single IMPS transfer of ₹1,76,750 from Gadget Zone Dimapur
 * (mobile 8416042170) against the 5 auctions it paid for. Mirrors the writes of
 * mark-auction-sold.js (PAID Payment + AUCTION_WIN Order + PAYMENT_PENDING→SOLD)
 * and, for the A36, the re-award writes of _reaward-auction.js (winner fields +
 * bid statuses) — but with NO push, since it is marked paid in the same breath.
 *
 * Bank ref 23112602F45264B2 goes in razorpayPaymentId (what the admin shows).
 * Per-phone Payment rows (same shape as mark-auction-sold); they sum to the IMPS.
 *
 *   S22        355066968555419  ₹19,750  won outright
 *   iPhone 11  352924113274448  ₹13,000  won outright
 *   S25 Ultra  353708650865505  ₹70,250  won outright
 *   S26 5G     351690535614500  ₹58,250  won; reuse its existing (unpaid) order
 *   A36 5G     357178225960122  ₹15,500  re-award from the lapsed winner, then sell
 *
 * SAFETY: dry-run by default (writes nothing). Pass --commit to write. Idempotent:
 *   an auction no longer PAYMENT_PENDING, or already carrying our ref, is skipped.
 *   Asserts the batch totals exactly ₹1,76,750 before it will commit.
 * Run: node scripts/_settle-imps-gadgetzone.js [--commit]
 */
const assert = require('assert');
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const User = require('../src/models/User.model');
const { AUCTION_STATUS, BID_STATUS, ORDER_SOURCE } = require('../src/constants/auctionEnums');

const COMMIT = process.argv.includes('--commit');
const BUYER_MOBILE = '8416042170';
const REF = '23112602F45264B2';
const METHOD = 'IMPS';
const EXPECTED_TOTAL = 17675000; // ₹1,76,750 — must equal the sum of the lines below

const ITEMS = [
  { imei: '355066968555419', amount: 1975000, mode: 'win' },        // Samsung Galaxy S22
  { imei: '352924113274448', amount: 1300000, mode: 'win' },        // Apple iPhone 11
  { imei: '353708650865505', amount: 7025000, mode: 'win' },        // Samsung Galaxy S25 Ultra
  { imei: '351690535614500', amount: 5825000, mode: 'reuseOrder' }, // Samsung Galaxy S26 5G (existing unpaid order)
  {
    imei: '357178225960122', amount: 1550000, mode: 'reaward',      // Samsung Galaxy A36 5G
    newBid: '6b02c3e84270d8add797ea27',                             // store's ₹15,500 bid (was EXPIRED)
    oldBid: '6b02c3ae4270d8add797e923',                             // displaced ₹15,250 WON bid
    oldWinner: '6a86b5b354e332848a640321',
  },
];

const r = (p) => '₹' + (p / 100).toLocaleString('en-IN');

(async () => {
  // Self-check the config before touching prod: the lines must sum to the transfer.
  assert.strictEqual(
    ITEMS.reduce((s, i) => s + i.amount, 0),
    EXPECTED_TOTAL,
    'line items do not sum to the IMPS amount — refusing to run'
  );

  await mongoose.connect(env.mongodbUri);
  const ts = new Date();
  const buyer = await User.findOne({ mobile: BUYER_MOBILE }).select('name companyName _id').lean();
  assert(buyer, `buyer ${BUYER_MOBILE} not found`);

  console.log(COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***');
  console.log(`buyer=${buyer.companyName || buyer.name} ${buyer._id} | ref=${REF} (${METHOD}) | ts=${ts.toISOString()}\n`);

  let total = 0;
  for (const it of ITEMS) {
    const a = await Auction.findOne({ 'device.imei': it.imei }).lean();
    if (!a) { console.log(`SKIP ${it.imei}: no auction`); continue; }
    const label = `${a.device.brand} ${a.device.model} (${it.imei})`;
    const suffix = String(a._id).slice(-6);

    // Idempotency: already settled against this ref?
    if (a.status === AUCTION_STATUS.SOLD && await Payment.findOne({ auctionId: a._id, razorpayPaymentId: REF })) {
      console.log(`SKIP ${label}: already SOLD against ${REF}`);
      continue;
    }

    // ── A36: re-award to the buyer at their lapsed top bid, then sell ──────────
    if (it.mode === 'reaward') {
      const newBid = await Bid.findById(it.newBid).lean();
      const oldBid = await Bid.findById(it.oldBid).lean();
      assert.strictEqual(a.status, AUCTION_STATUS.PAYMENT_PENDING, `${label}: status ${a.status}, not PAYMENT_PENDING`);
      assert(newBid && String(newBid.auctionId) === String(a._id), `${label}: new bid not on this auction`);
      assert.strictEqual(String(newBid.bidderId), String(buyer._id), `${label}: new bid is not the buyer's`);
      assert.strictEqual(newBid.amountPaise, it.amount, `${label}: new bid is ${newBid.amountPaise}, not ${it.amount}`);
      assert(oldBid && String(oldBid.bidderId) === it.oldWinner, `${label}: displaced bid mismatch`);
      assert.strictEqual(String(a.winnerId), it.oldWinner, `${label}: current winner is ${a.winnerId}, not the one we expect to displace`);

      if (COMMIT) {
        const claimed = await Auction.findOneAndUpdate(
          { _id: a._id, status: AUCTION_STATUS.PAYMENT_PENDING, winnerId: it.oldWinner },
          { $set: { winnerId: buyer._id, winningBidId: it.newBid, salePricePaise: it.amount, paymentDueAt: null },
            $pull: { passedBidderIds: buyer._id } },
          { new: true }
        );
        assert(claimed, `${label}: auction changed under us during re-award; nothing written`);
        await Bid.updateOne({ _id: it.oldBid }, { status: BID_STATUS.LOST });
        await Bid.updateOne({ _id: it.newBid }, { status: BID_STATUS.WON });
        console.log(`RE-AWARD ${label} -> ${buyer._id} @ ${r(it.amount)} (old winner ${it.oldWinner} set LOST)`);
        a.winnerId = buyer._id; a.winningBidId = it.newBid; a.salePricePaise = it.amount; // reflect for the sell step
      } else {
        console.log(`WOULD RE-AWARD ${label} -> buyer @ ${r(it.amount)} (displaces ${it.oldWinner})`);
      }
    } else {
      // Clean wins + the reuse case: the buyer must already be the winner.
      assert.strictEqual(String(a.winnerId), String(buyer._id), `${label}: won by ${a.winnerId}, not the buyer — refusing to reassign`);
      assert.strictEqual(a.status, AUCTION_STATUS.PAYMENT_PENDING, `${label}: status ${a.status}, not PAYMENT_PENDING`);
    }

    // ── existing order handling ───────────────────────────────────────────────
    const existingOrder = await Order.findOne({ auctionId: a._id }).lean();
    if (it.mode === 'reuseOrder') {
      assert(existingOrder, `${label}: expected an existing order to reuse, found none`);
      assert(!existingOrder.paidAt, `${label}: existing order already paid (${existingOrder.paidAt})`);
      assert.strictEqual(existingOrder.amountPaise, it.amount, `${label}: existing order amount ${existingOrder.amountPaise} != ${it.amount}`);
      assert.strictEqual(String(existingOrder.buyerId), String(buyer._id), `${label}: existing order buyer mismatch`);
    } else {
      assert(!existingOrder, `${label}: unexpected existing order ${existingOrder && existingOrder._id} — refusing to double-create`);
    }
    // For a re-award we deliberately change the sale price, so this check is only
    // meaningful for the clean wins (the re-award path asserts newBid === it.amount).
    if (it.mode !== 'reaward') {
      assert.strictEqual(it.amount, a.salePricePaise ?? a.currentBidPaise, `${label}: sale price ${a.salePricePaise} != expected ${it.amount}`);
    }

    if (!COMMIT) {
      total += it.amount;
      console.log(`WOULD SELL ${label} ${r(it.amount)} -> SOLD, ${it.mode === 'reuseOrder' ? 'reuse order ' + existingOrder._id : 'new order'} + payment (ref=${REF})`);
      continue;
    }

    // ── write: PAID payment, order (new or reused), auction -> SOLD ────────────
    const payment = await Payment.create({
      userId: buyer._id,
      razorpayOrderId: `${METHOD}-${REF}-${suffix}`,
      razorpayPaymentId: REF,
      razorpaySignature: null,
      amountPaise: it.amount,
      currency: 'INR',
      purpose: 'AUCTION',
      auctionId: a._id,
      status: 'PAID',
      notes: { source: 'AUCTION_WIN', method: METHOD, manualPaymentRef: REF, manuallyMarkedPaidAt: ts },
    });

    let orderId;
    if (it.mode === 'reuseOrder') {
      await Order.updateOne({ _id: existingOrder._id }, { $set: { paymentId: payment._id, paidAt: ts } });
      orderId = existingOrder._id;
    } else {
      const order = await Order.create({
        auctionId: a._id,
        buyerId: buyer._id,
        sellerId: a.sellerId,
        sellerType: a.sellerType,
        source: ORDER_SOURCE.AUCTION_WIN,
        amountPaise: it.amount,
        bidId: a.winningBidId,
        paymentId: payment._id,
        paidAt: ts,
        shippingAddress: null,
      });
      orderId = order._id;
    }

    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: AUCTION_STATUS.PAYMENT_PENDING, winnerId: buyer._id },
      { $set: { status: AUCTION_STATUS.SOLD, soldAt: ts, paymentId: payment._id, paymentDueAt: null } },
      { new: true }
    );
    if (!claimed) {
      if (it.mode !== 'reuseOrder') await Order.deleteOne({ _id: orderId });
      await Payment.deleteOne({ _id: payment._id });
      console.log(`SKIP ${label}: auction not claimable (rolled back)`);
      continue;
    }
    total += it.amount;
    console.log(`SOLD ${label} ${r(it.amount)} | order=${orderId} | payment=${payment._id}`);
  }

  console.log(`\nTOTAL ${COMMIT ? 'recorded' : 'that would be recorded'}: ${r(total)} (IMPS was ${r(EXPECTED_TOTAL)})`);
  if (total !== EXPECTED_TOTAL) console.log('⚠ total does NOT match the IMPS amount — review before/after committing.');
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
