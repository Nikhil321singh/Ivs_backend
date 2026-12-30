/**
 * Apple IAP test fixtures.
 *
 * The appleProvider is mocked in the specs (see wallet-apple.test.js), so these
 * builders don't produce real JWS strings — they produce the plain-JSON strings
 * the mock understands. The mock JSON.parses the string and returns the
 * embedded payload + environment, which lets a single mock implementation cover
 * every case: a non-JSON string stands in for a forged/unverifiable JWS.
 */
const { APPLE_BUNDLE_ID } = require('../../src/constants/applePricing');

// Product ids, re-exported so specs don't hard-code the strings.
const PRODUCTS = {
  TOKENS_20: 'com.grest.grestpartners.tokens.20',
  TOKENS_25: 'com.grest.grestpartners.tokens.25',
  TOKENS_50: 'com.grest.grestpartners.tokens.50',
  TOKENS_100: 'com.grest.grestpartners.tokens.100',
};

let seq = 0;
const uniqueTxnId = () => `txn_${Date.now()}_${(seq += 1)}`;

/**
 * A signed StoreKit 2 transaction, as the mocked verifier expects it. `price` is
 * in Apple milli-units (amountPaise = price / 10). Pass `revocationDate` to
 * simulate a revoked purchase.
 */
const signedTransaction = ({
  transactionId = uniqueTxnId(),
  originalTransactionId,
  productId = PRODUCTS.TOKENS_20,
  environment = 'Production',
  price = 200000,
  currency = 'INR',
  revocationDate,
} = {}) =>
  JSON.stringify({
    environment,
    payload: {
      transactionId,
      originalTransactionId: originalTransactionId || transactionId,
      productId,
      bundleId: APPLE_BUNDLE_ID,
      price,
      currency,
      ...(revocationDate ? { revocationDate } : {}),
    },
  });

/** An App Store Server Notification V2 signed payload, as the mock expects it. */
const signedNotification = ({
  notificationType = 'REFUND',
  transactionId = uniqueTxnId(),
  productId = PRODUCTS.TOKENS_20,
  environment = 'Production',
} = {}) =>
  JSON.stringify({
    environment,
    payload: {
      notificationType,
      data: {
        environment,
        signedTransactionInfo: JSON.stringify({
          environment,
          payload: { transactionId, productId, bundleId: APPLE_BUNDLE_ID },
        }),
      },
    },
  });

module.exports = { PRODUCTS, uniqueTxnId, signedTransaction, signedNotification };
