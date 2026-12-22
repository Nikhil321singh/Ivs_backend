/**
 * One-off: brings orders created before order numbers existed up to date.
 *
 *   - gives each one a number, BD-<year>/<month>/<seq>, in the month it was
 *     created (India time), oldest first, continuing that month's counter;
 *   - fills its `items` list from its single device, the shape every order has
 *     now (see src/models/Order.model.js).
 *
 * Shows what it would do and changes nothing, unless run with --apply.
 * Safe to run again: orders that already have a number are skipped.
 *
 *   node scripts/migrate-order-numbers.js            # preview
 *   node scripts/migrate-order-numbers.js --apply    # write
 *
 * Uses MONGODB_URI (from .env unless set in the shell). Check the database it
 * prints before using --apply.
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Order = require('../src/models/Order.model');
const Counter = require('../src/models/Counter.model');
const orderNumber = require('../src/utils/orderNumber');

/* eslint-disable no-console, no-await-in-loop */

const APPLY = process.argv.includes('--apply');

const run = async () => {
  await mongoose.connect(env.mongodbUri);
  const { host, name } = mongoose.connection;
  console.log(`database: ${name} @ ${host}`);
  console.log(APPLY ? 'mode: APPLY (writing)\n' : 'mode: preview (nothing is written; add --apply)\n');

  const orders = await Order.collection
    .find({ $or: [{ orderNumber: null }, { orderNumber: { $exists: false } }] })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

  // In preview the counters are only read, so carry the running total here.
  const previewSeq = new Map();
  let numbered = 0;
  let itemsFilled = 0;

  for (const order of orders) {
    const month = orderNumber.monthOf(order.createdAt || order._id.getTimestamp());
    const key = `order-${month.year}-${month.month}`;

    let seq;
    if (APPLY) {
      ({ seq } = await Counter.findOneAndUpdate(
        { _id: key },
        { $inc: { seq: 1 } },
        { upsert: true, new: true }
      ));
    } else {
      if (!previewSeq.has(key)) previewSeq.set(key, (await Counter.findById(key))?.seq || 0);
      seq = previewSeq.get(key) + 1;
      previewSeq.set(key, seq);
    }
    const number = orderNumber.format(month, seq);

    const set = { orderNumber: number };
    if (!order.items?.length && order.auctionId) {
      set.items = [
        {
          auctionId: order.auctionId,
          sellerId: order.sellerId,
          sellerType: order.sellerType ?? null,
          bidId: order.bidId ?? null,
          amountPaise: order.amountPaise,
        },
      ];
      itemsFilled += 1;
    }

    console.log(
      `  ${String(order._id)}  ${(order.createdAt || '').toISOString?.().slice(0, 10) || '?'}  -> ${number}` +
        (set.items ? '  (+ items)' : '')
    );

    if (APPLY) {
      // Guarded so a concurrent run cannot number the same order twice.
      await Order.collection.updateOne(
        { _id: order._id, $or: [{ orderNumber: null }, { orderNumber: { $exists: false } }] },
        { $set: set }
      );
    }
    numbered += 1;
  }

  // Adds the new indexes only; never drops one.
  if (APPLY) await Order.createIndexes();

  console.log(`\n${numbered} order(s) ${APPLY ? 'numbered' : 'would be numbered'}, ${itemsFilled} given an items list.`);
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error('ERROR:', err.message);
  await mongoose.disconnect();
  process.exit(1);
});
