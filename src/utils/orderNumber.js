const Counter = require('../models/Counter.model');

/**
 * Order numbers: BD-<year>/<month>/<sequence>, e.g. BD-2026/12/001.
 *
 * The sequence restarts at 001 every month and is never reused. The month is
 * India's (Asia/Kolkata), so an order placed at 00:30 on 1 January IST belongs
 * to January even though it is still 31 December in UTC. Past 999 it simply
 * grows to four digits.
 */

const TIME_ZONE = 'Asia/Kolkata';

const monthOf = (date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { year: get('year'), month: get('month') };
};

const format = ({ year, month }, seq) => `BD-${year}/${month}/${String(seq).padStart(3, '0')}`;

const next = async (date = new Date()) => {
  const month = monthOf(date);
  const key = `order-${month.year}-${month.month}`;
  const bump = () =>
    Counter.findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { upsert: true, new: true });

  let counter;
  try {
    counter = await bump();
  } catch (err) {
    // Two requests created this month's counter at the same moment; the loser
    // retries against the document the winner just made.
    if (err.code !== 11000) throw err;
    counter = await bump();
  }

  return format(month, counter.seq);
};

module.exports = { next, monthOf, format };
