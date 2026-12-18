/**
 * One search box for "which phone is this?" across the admin auction screens.
 *
 *   "359793750614361"   → that exact IMEI
 *   "3", "35142"        → IMEIs starting with those digits, from the first digit
 *   "iphone 15 pro"     → every word must hit brand or model, so
 *   "apple 15 pro max"     brand and model can be mixed in any order
 *
 * Only IMEI and model (with brand) are searched — nothing else.
 *
 * Words are matched at a word start, so "15" finds "iPhone 15" but not "115",
 * and every word is regex-escaped — operator input is never a pattern.
 */

const MAX_LEN = 64;
const IMEI_LEN = 15;
const MIN_IMEI_DIGITS = 1;

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Trimmed, single-spaced, length-capped search text; '' when blank. */
const normalise = (raw) =>
  String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LEN);

/** The digits of an IMEI-looking input (spaces/dashes allowed), else null. */
const imeiDigits = (text) => {
  if (!/^[\d\s-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, '');
  return digits.length >= MIN_IMEI_DIGITS ? digits : null;
};

/**
 * Mongo filter for Auction documents matching the search, or null when the
 * search is blank. `prefix` lets the same filter run against an embedded
 * auction (e.g. 'auction.'), though callers normally resolve auction ids.
 */
const deviceSearchQuery = (raw, prefix = '') => {
  const text = normalise(raw);
  if (!text) return null;

  const p = (field) => `${prefix}${field}`;

  const words = text.split(' ');
  const modelFilter = {
    $and: words.map((word) => {
      const rx = new RegExp(`(^|[\\s(/-])${escapeRegex(word)}`, 'i');
      return { $or: [{ [p('device.brand')]: rx }, { [p('device.model')]: rx }] };
    }),
  };

  const digits = imeiDigits(text);
  if (!digits) return modelFilter;

  // A full IMEI is exact. Shorter digits match the IMEI from its first digit
  // (as typed off the box, left to right), or a number in the model ("16").
  if (digits.length === IMEI_LEN) {
    return { $or: [{ [p('device.imei')]: digits }, { [p('diagnosisReport.imei')]: digits }] };
  }
  const rx = new RegExp(`^${digits}`);
  return { $or: [{ [p('device.imei')]: rx }, { [p('diagnosisReport.imei')]: rx }, modelFilter] };
};

/** True when the text looks like a 10-digit Indian mobile number. */
const isMobile = (raw) => /^\d{10}$/.test(normalise(raw).replace(/[\s-]/g, ''));

module.exports = { deviceSearchQuery, escapeRegex, normalise, isMobile };
