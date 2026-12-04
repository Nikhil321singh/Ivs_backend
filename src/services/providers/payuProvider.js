const axios = require('axios');
const crypto = require('crypto');
const env = require('../../config/env');

/**
 * PayU (classic "key + salt" hosted checkout) integration.
 *
 * Implemented with axios + crypto only — no PayU SDK — to match the existing
 * provider style (see razorpayProvider.js). This module is the ONLY place the
 * merchant key and salt are used: it signs the outbound request hash and
 * verifies the reverse hash on the response, so neither secret ever has to be
 * handed to the POS that calls our /wrapper/payu/* endpoints.
 *
 * Classic PayU is a browser FORM POST, not a redirect to a GET URL: the caller
 * must submit `params` (including `hash`) to `getPaymentUrl()`. There is no
 * "payment link" to open directly — buildPaymentRequest() returns everything
 * needed to POST that form.
 *
 * Hash sequences (both lower-case hex SHA-512), fixed by PayU:
 *   request : key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||SALT
 *   response: SALT|status|udf10|...|udf1|email|firstname|productinfo|amount|txnid|key
 * The response hash is computed from the fields PayU echoes back, not from what
 * we sent, because PayU may normalise values (notably `amount`) and the hash
 * must be checked against the exact strings it signed.
 */

const REQUEST_TIMEOUT = 10000;

// Hosted-checkout form targets. Test and production are different hosts.
const PAYMENT_URLS = {
  test: 'https://test.payu.in/_payment',
  production: 'https://secure.payu.in/_payment',
};

// Server-to-server "verify_payment" endpoint (form=2). Same host split.
const VERIFY_URLS = {
  test: 'https://test.payu.in/merchant/postservice?form=2',
  production: 'https://info.payu.in/merchant/postservice?form=2',
};

/**
 * Require both secrets before any live call. Without this an unconfigured
 * deployment fails deep inside PayU with an opaque error; this way it fails
 * fast with MESSAGES.PAYU.NOT_CONFIGURED.
 */
const isConfigured = () => !!env.payu.key && !!env.payu.salt;

const getKey = () => env.payu.key;

const getPaymentUrl = () => PAYMENT_URLS[env.payu.mode];

const sha512 = (payload) => crypto.createHash('sha512').update(payload).digest('hex');

const safeEquals = (a, b) => {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Canonical amount string. The SAME string must appear in the form and in the
 * request hash, or PayU rejects the transaction — so formatting happens here,
 * once, and the result is used for both. Two decimals is PayU's expected shape.
 */
const formatAmount = (amount) => Number(amount).toFixed(2);

/**
 * Builds the signed classic-checkout request. Returns the form target and the
 * exact params to POST (hash included). Does not make any network call — the
 * browser does, by submitting the form to PayU.
 *
 * udf1 is reserved by the wrapper to carry the POS's return URL (see
 * wrapper.controller.js); callers get udf2–udf5 for their own data. The reverse
 * hash depends on udf1 matching between request and response, which PayU
 * guarantees by echoing it back untouched.
 */
const buildPaymentRequest = ({
  txnid,
  amount,
  productinfo,
  firstname,
  email,
  phone,
  surl,
  furl,
  udf1 = '',
  udf2 = '',
  udf3 = '',
  udf4 = '',
  udf5 = '',
}) => {
  const key = env.payu.key;
  const amountStr = formatAmount(amount);

  const hashString = [
    key,
    txnid,
    amountStr,
    productinfo,
    firstname,
    email,
    udf1,
    udf2,
    udf3,
    udf4,
    udf5,
    '', // udf6
    '', // udf7
    '', // udf8
    '', // udf9
    '', // udf10
    env.payu.salt,
  ].join('|');

  const hash = sha512(hashString);

  return {
    action: getPaymentUrl(),
    params: {
      key,
      txnid,
      amount: amountStr,
      productinfo,
      firstname,
      email,
      phone,
      surl,
      furl,
      udf1,
      udf2,
      udf3,
      udf4,
      udf5,
      hash,
    },
  };
};

/**
 * Verifies the reverse hash PayU sends with its surl/furl POST. Built from the
 * ECHOED fields so it matches exactly what PayU signed, including `additional
 * Charges` when the merchant account adds them (it is prepended to the string
 * when present). Returns false on any mismatch, missing hash, or wrong merchant
 * key — never throws, so a tampered callback is a clean "unverified", not a 500.
 */
const verifyResponseHash = (body = {}) => {
  const { status, firstname, productinfo, amount, txnid, email, key, hash } = body;
  if (!hash || !key || key !== env.payu.key) return false;

  const udf = (i) => body[`udf${i}`] || '';

  let hashString = [
    env.payu.salt,
    status,
    udf(10),
    udf(9),
    udf(8),
    udf(7),
    udf(6),
    udf(5),
    udf(4),
    udf(3),
    udf(2),
    udf(1),
    email,
    firstname,
    productinfo,
    amount,
    txnid,
    key,
  ].join('|');

  // Present only on accounts PayU has enabled additional charges for. When it
  // is, PayU prepends it to the reverse-hash string; omitting this would reject
  // every otherwise-valid callback on such an account.
  if (body.additionalCharges) {
    hashString = `${body.additionalCharges}|${hashString}`;
  }

  return safeEquals(sha512(hashString), hash);
};

/**
 * Authoritative server-to-server status check. The browser redirect can be lost
 * (closed tab, dropped network), so this — not the callback — is what the POS
 * should trust. hash = sha512(key|command|var1|salt).
 *
 * Returns the per-txnid detail object PayU nests under transaction_details, or
 * null when PayU has no record of the txnid yet.
 */
const verifyPayment = async (txnid) => {
  const command = 'verify_payment';
  const hash = sha512(`${env.payu.key}|${command}|${txnid}|${env.payu.salt}`);

  const form = new URLSearchParams({
    key: env.payu.key,
    command,
    var1: txnid,
    hash,
  });

  const response = await axios.post(VERIFY_URLS[env.payu.mode], form.toString(), {
    timeout: REQUEST_TIMEOUT,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  const details = response.data?.transaction_details || {};
  return details[txnid] || null;
};

module.exports = {
  isConfigured,
  getKey,
  getPaymentUrl,
  formatAmount,
  buildPaymentRequest,
  verifyResponseHash,
  verifyPayment,
};
