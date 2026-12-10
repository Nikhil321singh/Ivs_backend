/* Set endAt on a LIVE auction (by imei). Guarded: must be LIVE and the new end
   must be in the future. node _set-end.js <imei> --end <ISO> [--commit] */
const assert=require('assert');const mongoose=require('mongoose');
const connectDB=require('../src/config/database');const Auction=require('../src/models/Auction.model');
const {AUCTION_STATUS}=require('../src/constants/auctionEnums');
const COMMIT=process.argv.includes('--commit');
const ei=process.argv.indexOf('--end');const END=ei!==-1&&process.argv[ei+1]?new Date(process.argv[ei+1]):null;
const IMEI=process.argv.slice(2).find(a=>/^\d{14,16}$/.test(a));
(async()=>{assert(IMEI,'pass imei');assert(END&&!isNaN(END.getTime()),'--end <ISO> required');
const now=new Date();assert(END>now,`end ${END.toISOString()} not in future`);await connectDB();
const a=await Auction.findOne({'device.imei':IMEI}).sort({createdAt:-1}).lean();
assert(a,`no auction ${IMEI}`);const label=`${a.device.brand} ${a.device.model} (${IMEI}) [${a._id}]`;
assert(a.status===AUCTION_STATUS.LIVE,`status=${a.status}, not LIVE`);
console.log(`${COMMIT?'*** COMMIT ***':'*** DRY RUN ***'}  ${label}\n  endAt ${a.endAt.toISOString()} -> ${END.toISOString()}`);
if(!COMMIT)return mongoose.disconnect();
const c=await Auction.findOneAndUpdate({_id:a._id,status:AUCTION_STATUS.LIVE},{$set:{endAt:END}},{new:true});
assert(c&&c.endAt.getTime()===END.getTime(),'not updated');
console.log(`UPDATED endAt=${c.endAt.toISOString()}`);await mongoose.disconnect();})()
.catch(e=>{console.error('ERROR:',e.message);process.exit(1);});
