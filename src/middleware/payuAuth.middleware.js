const crypto = require('crypto');
const asyncHandler = require('../helpers/asyncHandler');
const env = require('../config/env');
const ApiError = require('../utils/apiError');
const httpStatus = require('../constants/httpStatus');
const MESSAGES = require('../constants/messages');

/**
 * Guards the PayU signing endpoints with a single standalone shared secret —
 * the X-Payu-Key header — compared in constant time against PAYU_WRAPPER_KEY.
 *
 * WHY NOT A VENDOR KEY: this key is generated ONCE and is not connected to the
 * Vendor collection. There is no per-caller identity, licence balance, or
 * database lookup behind it; the POS is a single trusted system holding one
 * key. So this never touches Mongo and attaches nothing to req.
 *
 * Fails SHUT: if PAYU_WRAPPER_KEY is unset the endpoints reject everything,
 * rather than silently becoming open. 401 on a missing or wrong key.
 */
const safeEquals = (a, b) => {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const payuAuth = asyncHandler(async (req, _res, next) => {
  if (!env.payu.wrapperKey) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYU.NOT_CONFIGURED);
  }

  const presented = req.headers['x-payu-key'];
  if (!presented || !safeEquals(presented, env.payu.wrapperKey)) {
    throw new ApiError(httpStatus.UNAUTHORIZED, MESSAGES.PAYU.INVALID_KEY);
  }

  next();
});

module.exports = payuAuth;
