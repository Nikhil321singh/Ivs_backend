require('../src/models/Payment.model');require('../src/models/User.model');
const m=require('mongoose');const e=require('../src/config/env');
const r=p=>'₹'+((p||0)/100).toLocaleString('en-IN');
(async()=>{await m.connect(e.mongodbUri);const P=m.model('Payment'),U=m.model('User');
for(const o of ['order_Tzxw6K0hQVgXP5','order_TzyDAeO628sPsA']){
 const p=await P.findOne({razorpayOrderId:o}).lean();
 const u=p&&p.userId?await U.findById(p.userId).select('name mobile').lean():null;
 console.log(o,'status='+(p&&p.status),r(p&&p.amountPaise),'buyer='+(u?(u.name||'-')+' '+u.mobile:(p&&p.userId)),'payId='+((p&&p.razorpayPaymentId)||'-'));
}
await m.disconnect();})().catch(e=>{console.error(e.message);process.exit(1)});
