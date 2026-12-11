/* Read-only: fetch the real payments Razorpay holds for one order. No writes.
   Run: node scripts/_rzp-order-status.js order_xxx */
const axios = require('axios');
const env = require('../src/config/env');
const orderId = process.argv[2];
const rupees = (p) => '₹' + (p / 100).toLocaleString('en-IN');
(async () => {
  const { data } = await axios.get(`${env.razorpay.apiBaseUrl}/orders/${orderId}/payments`, {
    timeout: 10000, auth: { username: env.razorpay.keyId, password: env.razorpay.keySecret },
  });
  const items = data.items || [];
  console.log(`Razorpay reports ${items.length} payment(s) on ${orderId}:`);
  for (const p of items) {
    console.log(`  [${p.id}] status=${p.status} ${rupees(p.amount)} method=${p.method} created_at=${new Date(p.created_at * 1000).toISOString()}`);
    console.log(`     refund_status=${p.refund_status || 'none'}  amount_refunded=${rupees(p.amount_refunded || 0)}`);
    // Pull the actual refund rows if any refund has been initiated.
    if ((p.amount_refunded || 0) > 0 || p.refund_status) {
      const { data: rf } = await axios.get(`${env.razorpay.apiBaseUrl}/payments/${p.id}/refunds`, {
        timeout: 10000, auth: { username: env.razorpay.keyId, password: env.razorpay.keySecret },
      });
      for (const r of rf.items || []) console.log(`     REFUND [${r.id}] status=${r.status} ${rupees(r.amount)} created_at=${new Date(r.created_at * 1000).toISOString()}`);
    }
  }
})().catch((e) => { console.error(e.response?.data || e.message); process.exit(1); });
