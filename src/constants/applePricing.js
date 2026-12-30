/**
 * Apple In-App Purchase (StoreKit 2) product catalogue for wallet token
 * top-ups on iOS.
 *
 * App Store guideline 3.1.1 requires digital goods bought inside the iOS app
 * (tokens that pay for IVS / Diagnose) to be sold through In-App Purchase, so
 * the iOS build buys these consumables with StoreKit 2 instead of opening
 * Razorpay. Android and web keep the Razorpay top-up flow untouched.
 *
 * The SERVER owns the product → token mapping. The signed transaction Apple
 * returns names only the product id; the token count is never taken from the
 * client. Keep this list in sync with the products configured in App Store
 * Connect (and with the iOS app's product ids).
 */
const APPLE_BUNDLE_ID = 'com.grest.grestpartners';

// Consumable product id → tokens credited. 1 token = ₹1, same economics as a
// Razorpay top-up (see constants/pricing.js).
const APPLE_PRODUCT_TOKENS = Object.freeze({
  'com.grest.grestpartners.tokens.20': 20,
  'com.grest.grestpartners.tokens.25': 25,
  'com.grest.grestpartners.tokens.50': 50,
  'com.grest.grestpartners.tokens.100': 100,
  'com.grest.grestpartners.tokens.200': 200,
  'com.grest.grestpartners.tokens.500': 500,
});

module.exports = Object.freeze({
  APPLE_BUNDLE_ID,
  APPLE_PRODUCT_TOKENS,
});
