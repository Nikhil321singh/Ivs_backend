/* Reconcile one Razorpay order the way the webhook would: fetch the real
   payments from Razorpay and, only if one is captured, run creditForPayment
   (CREATED→PAID flip + completeSale). Idempotent — safe to re-run.
   Run: node scripts/reconcile-razorpay-order.js order_U6ObtHBlnSYFqS */
const axios = require('axios');
const crypto = require('crypto');
const mongoose = require('mongoose');
const connectDB = require('../src/config/database');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment.model');
const paymentService = require('../src/services/payment.service');

const orderId = process.argv[2];
if (!orderId) { console.error('usage: reconcile-razorpay-order.js <order_id>'); process.exit(1); }
const rupees = (p) => '₹' + (p / 100).toLocaleString('en-IN');

(async () => {
  const { data } = await axios.get(`${env.razorpay.apiBaseUrl}/orders/${orderId}/payments`, {
    timeout: 10000,
    auth: { username: env.razorpay.keyId, password: env.razorpay.keySecret },
  });

  const payments = data.items || [];
  console.log(`\nRazorpay reports ${payments.length} payment(s) on ${orderId}:`);
  for (const p of payments) {
    console.log(`  [${p.id}] status=${p.status} ${rupees(p.amount)} method=${p.method} created_at=${new Date(p.created_at * 1000).toISOString()}`);
  }

  const captured = payments.find((p) => p.status === 'captured');
  if (!captured) {
    console.log('\nNo captured payment at Razorpay — nothing to reconcile. DB left unchanged.');
    return;
  }

  await connectDB();
  const payment = await Payment.findOne({ razorpayOrderId: orderId });
  if (!payment) { console.log('\nNo local Payment row for this order.'); return; }

  // Replay the exact production webhook: build a payment.captured event and
  // sign the raw body with the webhook secret, so handleWebhook runs unchanged.
  console.log(`\nCaptured at Razorpay — replaying payment.captured webhook (was status=${payment.status})...`);
  const rawBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: {
      id: captured.id,
      order_id: orderId,
      captured_at: captured.captured_at || captured.created_at,
      created_at: captured.created_at,
    } } },
  });
  const signature = crypto.createHmac('sha256', env.razorpay.webhookSecret).update(rawBody).digest('hex');
  await paymentService.handleWebhook(rawBody, signature);

  const after = await Payment.findOne({ razorpayOrderId: orderId }).lean();
  console.log(`Done. Payment status now=${after.status} razorpayPaymentId=${after.razorpayPaymentId}`);
})()
  .catch((e) => { console.error(e.response?.data || e); process.exit(1); })
  .finally(() => mongoose.disconnect());
