/* ===========================================================================
 * Buy-now a mapped set of DRAFT platform listings off-platform, each stamped
 * with the REAL bank/UPI reference from its payment slip. Same write shape as
 * the app's Buy Now flow: PAID Payment + BUY_NOW Order + Auction -> SOLD
 * (winner = buyer) at buyNow price. razorpayPaymentId carries the slip ref so it
 * shows on the admin Payments page; notes.manualPaymentRef repeats it.
 *
 * The two OnePlus devices below are jointly funded by four small leftover slips
 * plus the ₹3,000 residue of the ₹1,00,000 card, so they share one MIX ref.
 *
 * SAFETY: dry-run by default — prints and writes nothing. Pass --commit to
 *         write. Only touches auctions still DRAFT with no existing order;
 *         rolls back the payment+order if the auction can't be claimed.
 *
 * Usage: node scripts/buy-now-map.js [--commit]
 * ======================================================================== */
const assert = require('assert');
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Auction = require('../src/models/Auction.model');
const Order = require('../src/models/Order.model');
const Payment = require('../src/models/Payment.model');
const User = require('../src/models/User.model');

const COMMIT = process.argv.includes('--commit');
const BUYER_ID = '6a8d7ebff45da0b2a1d79212'; // SHAHEEN COMMUNICATION (mobile stored as 9520554904 + countryCode +91)
const MIX = 'MIX-320427094517-113436811382-633504665689-959971584035';
const r = (p) => (p == null ? '—' : '₹' + (p / 100).toLocaleString('en-IN'));

// imei -> { ref, method } using the real slip references.
const MAP = {
  '357361092678106': { ref: '144513106464', method: 'SLICE' },   // XR      } slice ₹20,000
  '352884113482559': { ref: '144513106464', method: 'SLICE' },   // XR      }
  '352772520442664': { ref: '795029157597', method: 'PHONEPE' }, // S23     } PhonePe ₹48,000
  '357291091823660': { ref: '795029157597', method: 'PHONEPE' }, // XS Max  }
  '866923061475733': { ref: '795029157597', method: 'PHONEPE' }, // NordCE3 }
  '865806085530636': { ref: '483244858652', method: 'PHONEPE' }, // Reno15  } PhonePe ₹50,000
  '868768054554772': { ref: '483244858652', method: 'PHONEPE' }, // 9 Pro   }
  '358480442903268': { ref: '342425193383', method: 'PHONEPE' }, // A36     } PhonePe ₹34,000
  '352485228414618': { ref: '342425193383', method: 'PHONEPE' }, // A55     }
  '353578852054376': { ref: '000000000997', method: 'HDFC_CARD' }, // S24U  } HDFC card ₹1,00,000
  '353835883367247': { ref: '000000000997', method: 'HDFC_CARD' }, // S23U  } (₹3,000 residue -> MIX)
  '350386306508069': { ref: '392567182499', method: 'PHONEPE' }, // A34       PhonePe ₹10,000
  '860957066890138': { ref: MIX, method: 'MIX' },                // 12R     } Paytm+PhonePe+GPay+PhonePe
  '867735066301352': { ref: MIX, method: 'MIX' },                // 11R     } ₹36,500 + ₹3,000 card residue
};

(async () => {
  await mongoose.connect(env.mongodbUri);
  const ts = new Date();
  const buyer = await User.findById(BUYER_ID).select('name _id userType').lean();
  assert(buyer, `buyer ${BUYER_ID} not found`);

  console.log(`${COMMIT ? '*** COMMIT ***' : '*** DRY RUN — nothing written ***'}`);
  console.log(`buyer=${buyer.name} ${buyer._id} (${buyer.userType}) | ts=${ts.toISOString()}\n`);

  const perRef = {};
  let grand = 0;
  for (const [imei, { ref, method }] of Object.entries(MAP)) {
    const a = await Auction.findOne({ 'device.imei': imei, status: 'DRAFT' }).lean();
    if (!a) { console.log(`SKIP ${imei}: no DRAFT auction`); continue; }
    const label = `${a.device.brand} ${a.device.model} (${imei})`;
    if (await Order.findOne({ auctionId: a._id }).lean()) { console.log(`SKIP ${label}: already has order`); continue; }
    const amount = a.buyNowPricePaise;
    assert(amount > 0, `${label}: no buyNow price`);
    perRef[ref] = (perRef[ref] || 0) + amount;
    grand += amount;

    if (!COMMIT) { console.log(`WOULD BUY ${label} ${r(amount)} -> SOLD (${method} ${ref})`); continue; }

    const suffix = String(a._id).slice(-6);
    const payment = await Payment.create({
      userId: buyer._id,
      razorpayOrderId: `${method}-${suffix}`,
      razorpayPaymentId: ref,
      razorpaySignature: null,
      amountPaise: amount,
      currency: 'INR',
      purpose: 'AUCTION',
      auctionId: a._id,
      status: 'PAID',
      notes: { source: 'BUY_NOW', method, manualPaymentRef: ref, manuallyMarkedPaidAt: ts },
    });
    const order = await Order.create({
      auctionId: a._id, buyerId: buyer._id, sellerId: a.sellerId, sellerType: a.sellerType,
      source: 'BUY_NOW', amountPaise: amount, bidId: null, paymentId: payment._id, paidAt: ts, shippingAddress: null,
    });
    const claimed = await Auction.findOneAndUpdate(
      { _id: a._id, status: 'DRAFT' },
      { $set: { status: 'SOLD', winnerId: buyer._id, winningBidId: null, salePricePaise: amount, soldAt: ts, paymentId: payment._id, paymentDueAt: null } },
      { new: true }
    );
    if (!claimed) {
      await Order.deleteOne({ _id: order._id });
      await Payment.deleteOne({ _id: payment._id });
      console.log(`SKIP ${label}: auction no longer DRAFT (rolled back)`);
      continue;
    }
    console.log(`SOLD ${label} ${r(amount)} (${method} ${ref}) | order=${order._id} | payment=${payment._id}`);
  }

  console.log('\n--- per-reference device total vs slip ---');
  const SLIP = { '144513106464': 2000000, '795029157597': 4800000, '483244858652': 5000000,
    '342425193383': 3400000, '000000000997': 10000000, '392567182499': 1000000, [MIX]: 3650000 };
  for (const [ref, sum] of Object.entries(perRef)) {
    const slip = SLIP[ref];
    const diff = slip != null ? sum - slip : null;
    console.log(`  ${ref}: devices ${r(sum)} | slip ${r(slip)}${diff ? ` | diff ${r(diff)}` : ''}`);
  }
  console.log(`\n  GRAND TOTAL ${COMMIT ? 'recorded' : 'that would be recorded'}: ${r(grand)}  (expected ₹2,98,500)`);
  await mongoose.disconnect();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
