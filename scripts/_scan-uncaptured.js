/* Read-only: find auction payments stuck at CREATED in our DB that Razorpay
   actually CAPTURED (missed webhooks) — single-device (auctionId) and cart
   checkouts (auctionIds) alike. No writes. Reconcile each with
   scripts/reconcile-razorpay-order.js <order_id> (it replays the webhook
   generically, so it settles a cart payment the same way as a single one).
   Run: node scripts/_scan-uncaptured.js [days]  (default 30) */
const axios = require('axios');
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment.model');
const Auction = require('../src/models/Auction.model');

const DAYS = Number(process.argv[2]) || 30;
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

(async () => {
  await mongoose.connect(env.mongodbUri);
  console.log(`db: ${mongoose.connection.name} @ ${mongoose.connection.host}  (last ${DAYS} days)\n`);

  const since = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000);
  const rows = await Payment.find({
    status: 'CREATED',
    razorpayOrderId: /^order_/, // real gateway orders only (skip manual NEFT refs)
    $or: [{ auctionId: { $ne: null } }, { auctionIds: { $exists: true, $ne: [] } }],
    createdAt: { $gte: since },
  }).sort({ createdAt: -1 }).lean();

  console.log(`${rows.length} CREATED auction payment(s) to check against Razorpay…\n`);
  const captured = [];
  for (const p of rows) {
    let items = [];
    try {
      const { data } = await axios.get(`${env.razorpay.apiBaseUrl}/orders/${p.razorpayOrderId}/payments`, {
        timeout: 10000, auth: { username: env.razorpay.keyId, password: env.razorpay.keySecret },
      });
      items = data.items || [];
    } catch (e) {
      console.log(`  ? ${p.razorpayOrderId}: Razorpay lookup failed (${e.response?.status || e.message})`);
      continue;
    }
    const cap = items.find((x) => x.status === 'captured');
    if (!cap) continue;

    if (p.auctionIds?.length) {
      const auctions = await Auction.find({ _id: { $in: p.auctionIds } }).select('device status').lean();
      captured.push({
        order: p.razorpayOrderId,
        amount: p.amountPaise,
        payId: cap.id,
        cart: auctions.map((a) => `${a.device?.imei || '—'}(${a.status})`).join(', '),
      });
    } else {
      const a = await Auction.findById(p.auctionId).select('device status').lean();
      captured.push({ order: p.razorpayOrderId, amount: p.amountPaise, payId: cap.id, imei: a?.device?.imei, auctionStatus: a?.status });
    }
  }

  console.log(`\n=== ${captured.length} MISSED-WEBHOOK payment(s): CREATED here, CAPTURED at Razorpay ===`);
  for (const c of captured) {
    if (c.cart) console.log(`  ${c.order}  ${r(c.amount).padEnd(11)} ${c.payId}  CART: ${c.cart}`);
    else console.log(`  ${c.order}  ${r(c.amount).padEnd(11)} ${c.payId}  imei=${c.imei || '—'}  auction=${c.auctionStatus}`);
  }
  if (captured.length) {
    console.log('\nReconcile each with:');
    captured.forEach((c) => console.log(`  node scripts/reconcile-razorpay-order.js ${c.order}`));
  }
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
