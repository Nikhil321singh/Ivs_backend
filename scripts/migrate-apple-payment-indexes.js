/**
 * Migrates the `payments` collection for Apple IAP support.
 *
 * Before: razorpayOrderId had a plain unique index (`razorpayOrderId_1`) created
 * by `unique: true` on the schema field. That index treats every Apple row's
 * MISSING razorpayOrderId as a single `null` value, so the second Apple top-up
 * would collide on a duplicate key.
 *
 * After: razorpayOrderId and appleTransactionId each get a PARTIAL unique index
 * that only covers rows where the field is actually a string. Existing Razorpay
 * rows keep their uniqueness guarantee; Apple rows (no razorpayOrderId) and
 * Razorpay rows (no appleTransactionId) are simply excluded from the respective
 * index.
 *
 * This is safe to run more than once: dropping a missing index is ignored, and
 * syncIndexes is itself idempotent.
 *
 * Usage:  node scripts/migrate-apple-payment-indexes.js
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const Payment = require('../src/models/Payment.model');

/* eslint-disable no-console */

const run = async () => {
  await mongoose.connect(env.mongodbUri);
  console.log('[migrate] connected to', env.mongodbUri);

  const collection = Payment.collection;

  // 1. Drop the old plain-unique index if it is still present. Its name is the
  //    default Mongo gives a single-field index: `<field>_1`.
  try {
    const indexes = await collection.indexes();
    const old = indexes.find((i) => i.name === 'razorpayOrderId_1' && !i.partialFilterExpression);
    if (old) {
      await collection.dropIndex('razorpayOrderId_1');
      console.log('[migrate] dropped old non-partial index razorpayOrderId_1');
    } else {
      console.log('[migrate] no old non-partial razorpayOrderId_1 index to drop');
    }
  } catch (err) {
    // 26/27 = ns/index not found — nothing to drop, which is fine.
    if (err.codeName === 'IndexNotFound' || err.code === 27) {
      console.log('[migrate] razorpayOrderId_1 index not found — skipping drop');
    } else {
      throw err;
    }
  }

  // 2. Build every index the current schema declares (the two partial unique
  //    indexes included) and remove any the schema no longer declares.
  await Payment.syncIndexes();
  console.log('[migrate] syncIndexes complete');

  const after = await collection.indexes();
  console.log('[migrate] current indexes:');
  for (const i of after) {
    console.log(
      `  - ${i.name}${i.unique ? ' (unique)' : ''}${
        i.partialFilterExpression ? ` partial=${JSON.stringify(i.partialFilterExpression)}` : ''
      }`
    );
  }

  await mongoose.disconnect();
  console.log('[migrate] done');
};

run().catch((err) => {
  console.error('[migrate] failed:', err);
  process.exit(1);
});
