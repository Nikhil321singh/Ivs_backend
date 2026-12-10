/* Read-only: list every Payment for the given IMEIs with razorpayOrderId AND
   razorpayPaymentId, to spot a payment id reused across orders. node _pay-ids.js <imei...> */
const mongoose=require('mongoose');const connectDB=require('../src/config/database');
const Auction=require('../src/models/Auction.model');const Payment=require('../src/models/Payment.model');
const r=p=>p==null?'—':'₹'+(p/100).toLocaleString('en-IN');
(async()=>{await connectDB();
for(const imei of process.argv.slice(2)){
 const as=await Auction.find({'device.imei':imei}).lean();
 for(const a of as){
  const pays=await Payment.find({auctionId:a._id}).sort({createdAt:-1}).lean();
  for(const p of pays)console.log(`${imei} [${String(a._id).slice(-6)}] ${a.status.padEnd(16)} ${p.status.padEnd(8)} ${r(p.amountPaise)}  order=${p.razorpayOrderId}  payId=${p.razorpayPaymentId||'—'}`);
 }}
await mongoose.disconnect();})().catch(e=>{console.error(e.message);process.exit(1);});
