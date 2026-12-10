/* Confirm listOrders populates paymentId.razorpayPaymentId distinctly. */
const mongoose=require('mongoose');const connectDB=require('../src/config/database');
require("../src/models/Payment.model");require("../src/models/Auction.model");require("../src/models/User.model");const orderService=require("../src/services/order.service.js");
(async()=>{await connectDB();
 const {items}=await orderService.list({limit:200});
 const o1=items.find(o=>String(o._id)==='6b169a4c4270d8add7a175a6');
 const o2=items.find(o=>String(o._id)==='6b16a5c94270d8add7a18388');
 const show=o=>o&&`${String(o._id).slice(-6)} paymentId=${o.paymentId&&typeof o.paymentId==='object'?'OBJ{razorpayPaymentId:'+o.paymentId.razorpayPaymentId+'}':o.paymentId}`;
 console.log(show(o1));console.log(show(o2));
 await mongoose.disconnect();})().catch(e=>{console.error(e.message);process.exit(1);});
