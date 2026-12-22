const mongoose = require('mongoose');

/**
 * Named sequences, one document per sequence: `{ _id: 'order-2026-12', seq: 7 }`.
 * Incremented with an atomic $inc, so two requests never get the same number.
 */
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0 },
  },
  { versionKey: false }
);

module.exports = mongoose.model('Counter', counterSchema);
