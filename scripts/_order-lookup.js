/* Read-only: dump one order + its auction & payment by order _id. node _order-lookup.js <id> */
const mongoose=require('mongoose');const connectDB=require('../src/config/database');
const Order=require('../src/models/Order.model');const Auction=require('../src/models/Auction.model');
const Payment=require('../src/models/Payment.model');const User=require('../src/models/User.model');
const r=p=>p==null?'—':'₹'+(p/100).toLocaleString('en-IN');
(async()=>{await connectDB();console.log('db:',mongoose.connection.name);
const o=await Order.findById(process.argv[2]).lean();
if(!o){console.log('NO ORDER for',process.argv[2]);return mongoose.disconnect();}
const a=await Auction.findById(o.auctionId).lean();
const buyer=await User.findById(o.buyerId).select('name mobile').lean();
const p=o.paymentId?await Payment.findById(o.paymentId).lean():null;
console.log(`ORDER [${o._id}] ${r(o.amountPaise)} ${o.source} paidAt=${o.paidAt?o.paidAt.toISOString():'—'} fulfil=${o.fulfilmentStatus}`);
console.log(`  buyer=${buyer?`${buyer.name||'—'} ${buyer.mobile}`:o.buyerId}`);
console.log(`  device=${a?`${a.device.brand} ${a.device.model} imei=${a.device.imei} status=${a.status}`:'(auction '+o.auctionId+' missing)'}`);
if(p)console.log(`  payment=[${p.razorpayOrderId}] ${p.status} ${r(p.amountPaise)}`);
await mongoose.disconnect();})().catch(e=>{console.error(e.message);process.exit(1);});
