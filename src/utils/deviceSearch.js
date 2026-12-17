/**
 * One search box for "which phone is this?" across the admin auction screens.
 *
 *   "359793750614361"   → that exact IMEI
 *   "3597937"           → IMEIs starting with those digits (4+ digits)
 *   "iphone 15 pro"     → every word must hit brand, model or storage, so
 *   "apple 15 pro max"     brand and model can be mixed in any order
 *   "vivo v40 128"         ("128" also matches 128 GB storage)
 *
 * Words are matched at a word start, so "15" finds "iPhone 15" but not "115",
 * and every word is regex-escaped — operator input is never a pattern.
 */

const MAX_LEN = 64;
const IMEI_LEN = 15;
const MIN_IMEI_DIGITS = 4;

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

  const digits = imeiDigits(text);
  if (digits) {
    const match = digits.length === IMEI_LEN ? digits : new RegExp(`^${digits}`);
    return { $or: [{ [p('device.imei')]: match }, { [p('diagnosisReport.imei')]: match }] };
  }

  const words = text.split(' ');
  return {
    $and: words.map((word) => {
      const rx = new RegExp(`(^|[\\s(/-])${escapeRegex(word)}`, 'i');
      const ors = [{ [p('device.brand')]: rx }, { [p('device.model')]: rx }];
      // Storage is stored as a number (GB): "128" or "128gb" should find it.
      const gb = word.match(/^(\d{2,4})(gb)?$/i);
      if (gb) ors.push({ [p('device.storageGb')]: Number(gb[1]) });
      return { $or: ors };
    }),
  };
};

/** True when the text looks like a 10-digit Indian mobile number. */
const isMobile = (raw) => /^\d{10}$/.test(normalise(raw).replace(/[\s-]/g, ''));

module.exports = { deviceSearchQuery, escapeRegex, normalise, isMobile };
