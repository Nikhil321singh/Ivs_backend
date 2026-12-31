/* Close the winner's payment window (PAYMENT_PENDING) for one IMEI, now.
 *
 *   node scripts/close-payment-window.js <imei>                 # preview, no writes
 *   node scripts/close-payment-window.js <imei> --apply         # close; offer to the next bidder
 *   node scripts/close-payment-window.js <imei> --apply --end   # close; no buyer, ready to relist
 *
 * Runs the same code as the window running out by itself (auctionCloser), so
 * the bids and notifications come out the same. Without --end, the next bidder
 * is only offered it when second chances are on in the admin settings.
 *
 * Refuses if money landed or the winner is at checkout. A Buy Now reservation is
 * a different thing: use release-buynow.js. */
const axios = require('axios');
const mongoose = require('mongoose');
const env = require('../src/config/env');
const connectDB = require('../src/config/database');
const Auction = require('../src/models/Auction.model');
const Bid = require('../src/models/Bid.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const auctionCloser = require('../src/services/auctionCloser.service');
const { confirmUnpaid } = require('../src/services/paymentReconciler.service');
const settingsService = require('../src/services/settings.service');
const { SETTING_KEYS } = require('../src/constants/settings');
const { AUCTION_STATUS } = require('../src/constants/auctionEnums');

const imei = process.argv[2];
const apply = process.argv.includes('--apply');
const end = process.argv.includes('--end');
const rupees = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));
const iso = (d) => (d ? new Date(d).toISOString() : '—');

const rzpPayments = async (orderId) => {
  const { data } = await axios.get(`${env.razorpay.apiBaseUrl}/orders/${orderId}/payments`, {
    timeout: 10000, auth: { username: env.razorpay.keyId, password: env.razorpay.keySecret },
  });
  return data.items || [];
};

/** Every reason this window must not be closed. Reads only. */
const findBlockers = async (a, now) => {
  const blockers = [];
  if (a.buyNowReservation) blockers.push('this is a Buy Now reservation — use release-buynow.js');
  if (a.soldAt || a.paymentId) blockers.push('the auction already has a sale recorded on it');
  if (a.checkoutHoldUntil > now) blockers.push(`the winner is at checkout until ${iso(a.checkoutHoldUntil)}`);

  // Cart checkouts pay for several devices, so they are found by the lists.
  const [orders, payments] = await Promise.all([
    Order.find({ $or: [{ auctionId: a._id }, { 'items.auctionId': a._id }] }).lean(),
    Payment.find({ $or: [{ auctionId: a._id }, { auctionIds: a._id }] }).sort({ createdAt: -1 }).lean(),
  ]);
  for (const o of orders) {
    console.log(`  ORDER [${o._id}] ${rupees(o.amountPaise)} paidAt=${iso(o.paidAt)} fulfilment=${o.fulfilmentStatus}`);
    if (o.paidAt) blockers.push(`order ${o._id} is paid`);
  }
  for (const p of payments) {
    console.log(`  PAYMENT [${p.razorpayOrderId}] ${p.status} ${rupees(p.amountPaise)} created=${iso(p.createdAt)}`);
    if (p.status === 'PAID') blockers.push(`payment ${p.razorpayOrderId} is PAID`);
    if (!['CREATED', 'FAILED'].includes(p.status) || !/^order_/.test(p.razorpayOrderId || '')) continue;
    try {
      const landed = (await rzpPayments(p.razorpayOrderId)).filter((r) => ['captured', 'authorized'].includes(r.status));
      console.log(`     razorpay: ${landed.length ? landed.map((r) => `${r.id} ${r.status}`).join(', ') : 'nothing paid'}`);
      for (const r of landed) blockers.push(`razorpay ${r.id} is ${r.status} on ${p.razorpayOrderId}`);
    } catch (e) {
      blockers.push(`could not check razorpay order ${p.razorpayOrderId}: ${e.response?.data?.error?.description || e.message}`);
    }
  }
  return blockers;
};

const main = async () => {
  if (!/^\d{14,16}$/.test(imei || '')) throw new Error('usage: node scripts/close-payment-window.js <imei> [--apply] [--end]');
  // Connecting must not build indexes on whichever database this is.
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await connectDB();
  console.log(`db: ${mongoose.connection.host}/${mongoose.connection.name}   mode: ${apply ? 'APPLY' : 'preview'}\n`);

  const auctions = await Auction.find({
    $or: [{ 'device.imei': imei }, { 'diagnosisReport.imei': imei }],
  }).sort({ createdAt: -1 }).lean();
  for (const x of auctions) console.log(`• ${x.device.brand} ${x.device.model} [${x._id}] status=${x.status}`);
  const pending = auctions.filter((x) => x.status === AUCTION_STATUS.PAYMENT_PENDING && x.winnerId);
  if (pending.length !== 1) throw new Error(`${pending.length} auctions with this IMEI are waiting for payment — nothing closed`);

  const [a] = pending;
  const now = new Date();
  console.log(`\nwinner=${a.winnerId}  price=${rupees(a.salePricePaise)}  window ends ${iso(a.paymentDueAt)}  (now ${iso(now)})`);

  const [bids, windowHours, secondChanceOn, blockers] = await Promise.all([
    Bid.find({ auctionId: a._id }).sort({ amountPaise: -1, createdAt: 1 }).lean(),
    settingsService.get(SETTING_KEYS.AUCTION_PAYMENT_WINDOW_HOURS),
    settingsService.get(SETTING_KEYS.AUCTION_SECOND_CHANCE_ENABLED),
    findBlockers(a, now),
  ]);
  const out = [...(a.passedBidderIds || []), a.sellerId, a.winnerId].map(String);
  const next = bids.find((b) => !out.includes(String(b.bidderId)));
  const secondChance = secondChanceOn === true && !end;

  if (blockers.length) {
    console.log('\nREFUSING to close:');
    for (const b of blockers) console.log(`  - ${b}`);
    process.exitCode = 2;
    return;
  }
  console.log(next
    ? `next bidder: ${next.bidderId} at ${rupees(next.amountPaise)}`
    : 'next bidder: none');
  console.log(secondChance && next
    ? `Closing offers it to that bidder at ${rupees(next.amountPaise)}, with ${windowHours} hours to pay.`
    : 'Closing ends the auction with no buyer (PAYMENT_EXPIRED); it can be relisted.');
  if (!apply) {
    console.log('Preview only — nothing changed. Add --apply to do it.');
    return;
  }

  // Asks Razorpay once more, and settles the sale instead if a payment came in.
  if (!(await confirmUnpaid(a))) throw new Error('the winner may just have paid — not closed, check it again');

  const sameHolder = {
    _id: a._id, status: AUCTION_STATUS.PAYMENT_PENDING, winnerId: a.winnerId, checkoutHoldUntil: { $not: { $gt: now } },
  };
  const lapsed = await Auction.findOneAndUpdate(sameHolder, { $set: { paymentDueAt: now } }, { new: true }).lean();
  const result = lapsed && (await auctionCloser.passOfferDown(lapsed, { now, windowHours, secondChance }));
  const after = await Auction.findById(a._id).lean();
  console.log(`\n${result ? 'CLOSED' : 'Not closed: it changed while this ran'}: status=${after.status}  winner=${after.winnerId || '—'}  price=${rupees(after.salePricePaise)}  window ends ${iso(after.paymentDueAt)}`);
  if (!result) process.exitCode = 1;
};

main()
  .catch((e) => { console.error(e.message || e); process.exitCode = 1; })
  .finally(() => mongoose.disconnect().catch(() => {}));
