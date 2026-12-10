/* Mirror the frontend exactly: build /users/:id recent.payments and the order
   payloads, run BOTH shipped matchers for the two reported orders. */
const mongoose=require('mongoose');const connectDB=require('../src/config/database');
const Order=require('../src/models/Order.model');const Payment=require('../src/models/Payment.model');
const isSettled=p=>/SUCCESS|CAPTURED|PAID|COMPLETED/i.test(p?.status||'');
const RECENT=20; // matches admin RECENT_LIMIT ballpark
// Payments.jsx (my fix): auction-based
function paymentsPageMatch(order,payments){
  const auctionId=order.auctionId?.id||order.auctionId?._id||order.auctionId;
  const forAuction=auctionId?payments.filter(p=>String(p.auctionId)===String(auctionId)):[];
  const cands=forAuction.length?forAuction:payments.filter(p=>p.amountPaise===order.amountPaise);
  return (cands.find(isSettled)||cands[0])?.razorpayPaymentId||null;
}
// orderInvoice.js matchRazorpayId (Orders page): paymentId-based then amount
function ordersPageMatch(order,payments){
  if(order.paymentId){const byId=payments.find(p=>String(p.id??p._id)===String(order.paymentId));if(byId)return byId.razorpayPaymentId||'';}
  const same=payments.filter(p=>p.amountPaise===order.amountPaise);
  return (same.find(isSettled)||same[0])?.razorpayPaymentId||'';
}
(async()=>{await connectDB();
 const o1=await Order.findById('6b169a4c4270d8add7a175a6').lean();
 const o2=await Order.findById('6b16a5c94270d8add7a18388').lean();
 const buyer=o1.buyerId;
 const payments=(await Payment.find({userId:buyer}).sort({createdAt:-1}).limit(RECENT).lean()).map(({_id,...r})=>({id:String(_id),...r}));
 console.log(`buyer has ${payments.length} recent payments; o1.paymentId=${o1.paymentId} o2.paymentId=${o2.paymentId}`);
 console.log('\nPayments page (auction match):');
 console.log('  o1 ->',paymentsPageMatch(o1,payments),'\n  o2 ->',paymentsPageMatch(o2,payments));
 console.log('\nOrders page (paymentId match):');
 console.log('  o1 ->',ordersPageMatch(o1,payments),'\n  o2 ->',ordersPageMatch(o2,payments));
 await mongoose.disconnect();})().catch(e=>{console.error(e.message);process.exit(1);});
