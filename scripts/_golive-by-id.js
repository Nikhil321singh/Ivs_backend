/* Guarded SCHEDULED->LIVE by auction _id (test seed IMEIs are <14 digits, so the
   IMEI-based tool rejects them). Keeps the existing endAt. node _golive-by-id.js <id> */
const assert=require('assert');const mongoose=require('mongoose');
const connectDB=require('../src/config/database');const Auction=require('../src/models/Auction.model');
const {AUCTION_STATUS}=require('../src/constants/auctionEnums');
const ID=process.argv[2];
(async()=>{assert(ID,'pass auction id');await connectDB();const now=new Date();
const c=await Auction.findOneAndUpdate({_id:ID,status:AUCTION_STATUS.SCHEDULED,bidCount:0},
 {$set:{status:AUCTION_STATUS.LIVE,startAt:now}},{new:true});
assert(c,'not SCHEDULED/0-bids — refused');assert(c.endAt>now,'endAt not future');
console.log(`LIVE ${c.device.brand} ${c.device.model} (${c.device.imei}) until ${c.endAt.toISOString()}`);
await mongoose.disconnect();})().catch(e=>{console.error('ERROR:',e.message);process.exit(1);});
