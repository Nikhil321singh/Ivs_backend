/**
 * Date-range and sort parameters for paginated admin lists, applied in the
 * query so page counts and page contents agree with what the filters show.
 *
 * `from` / `to` are 'YYYY-MM-DD' calendar days in India time (the admin panel
 * is used in IST): `to` includes the whole of that day.
 */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const IST = '+05:30';

const dayStart = (day) => (DAY_RE.test(day || '') ? new Date(`${day}T00:00:00.000${IST}`) : null);
const dayEnd = (day) => (DAY_RE.test(day || '') ? new Date(`${day}T23:59:59.999${IST}`) : null);

/** `{ field: { $gte, $lte } }` for the given days, or {} when neither is set/valid. */
const dateRangeFilter = (field, from, to) => {
  const range = {};
  const start = dayStart(from);
  const end = dayEnd(to);
  if (start && !Number.isNaN(start.getTime())) range.$gte = start;
  if (end && !Number.isNaN(end.getTime())) range.$lte = end;
  return Object.keys(range).length ? { [field]: range } : {};
};

/** Mongo sort on `field`, newest first unless `sort === 'oldest'`, with a stable tiebreak. */
const dateSort = (field, sort) => {
  const dir = sort === 'oldest' ? 1 : -1;
  return { [field]: dir, _id: dir };
};

module.exports = { dateRangeFilter, dateSort };
