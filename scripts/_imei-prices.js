const mongoose=require('mongoose');const connectDB=require('../src/config/database');
const Auction=require('../src/models/Auction.model');
const IMEIS=process.argv.slice(2).filter(a=>/^\d{14,16}$/.test(a));
const r=p=>p==null?'—':'₹'+(p/100).toLocaleString('en-IN');
(async()=>{await connectDB();let t=0;
for(const imei of IMEIS){const a=await Auction.findOne({'device.imei':imei}).sort({createdAt:-1}).lean();
if(!a){console.log(`${imei}  NO AUCTION`);continue;}
t+=a.buyNowPricePaise||0;
console.log(`${imei}  ${a.status}  ${r(a.buyNowPricePaise)}  ${a.device.brand} ${a.device.model}`);}
console.log(`\nTOTAL buyNow: ${r(t)}`);await mongoose.disconnect();})().catch(e=>{console.error(e.message);process.exit(1);});
