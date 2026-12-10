/* Self-check for the Payments.jsx fix: replicate the auction-based matcher against
   real data and assert two same-amount orders resolve to DIFFERENT pay ids. */
const assert=require('assert');const mongoose=require('mongoose');const connectDB=require('../src/config/database');
const Order=require('../src/models/Order.model');const Payment=require('../src/models/Payment.model');
const isSettled=p=>/SUCCESS|CAPTURED|PAID|COMPLETED/i.test(p?.status||'');
// the new matcher (mirrors fetchOrderRazorpayId)
function resolve(order,payments){
  const auctionId=order.auctionId;
  const forAuction=auctionId?payments.filter(p=>String(p.auctionId)===String(auctionId)):[];
  const cands=forAuction.length?forAuction:payments.filter(p=>p.amountPaise===order.amountPaise);
  return (cands.find(isSettled)||cands[0])?.razorpayPaymentId||null;
}
(async()=>{await connectDB();
 const o1=await Order.findById('6b169a4c4270d8add7a175a6').lean(); // IMEI ...411
 const o2=await Order.findById('6b16a5c94270d8add7a18388').lean(); // IMEI ...008
 const buyer=o1.buyerId; const payments=await Payment.find({userId:buyer}).sort({createdAt:-1}).limit(30).lean();
 const r1=resolve(o1,payments), r2=resolve(o2,payments);
 console.log('order ...411 ->',r1);
 console.log('order ...008 ->',r2);
 // old (buggy) amount-only matcher for comparison
 const old=o=>{const s=payments.filter(p=>p.amountPaise===o.amountPaise);return (s.find(isSettled)||s[0])?.razorpayPaymentId;};
 console.log('OLD amount-only would give:', old(o1), '/', old(o2));
 assert(r1&&r2&&r1!==r2,'FAIL: still same');
 console.log('PASS: distinct pay ids');
 await mongoose.disconnect();})().catch(e=>{console.error(e.message);process.exit(1);});
