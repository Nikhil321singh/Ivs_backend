const fs = require('fs');
const path = require('path');
const {
  SignedDataVerifier,
  Environment,
} = require('@apple/app-store-server-library');
const env = require('../../config/env');

/* eslint-disable no-console */

/**
 * Apple In-App Purchase (StoreKit 2) verification for iOS wallet top-ups.
 *
 * Wraps the official `@apple/app-store-server-library` SignedDataVerifier,
 * mirroring razorpayProvider's shape: lazy configuration (so the server boots
 * before Apple credentials are provisioned) and a small, focused surface.
 *
 * IMPORTANT — production must accept BOTH Production and Sandbox transactions.
 * App Review runs the released, production-signed build against the production
 * server but completes purchases in the sandbox, so a store reviewer's top-up
 * arrives as a Sandbox JWS even though every other production user sends a
 * Production one. A verifier is bound to exactly one environment (it rejects a
 * JWS whose `environment` differs), so we build one per environment and try
 * Production first, then fall back to Sandbox — and record which one matched.
 */

// A verifier needs the whole chain back to an Apple root. Apple publishes G3
// (current) and G2 (older); ship both so a chain rooted at either verifies.
const ROOT_CERT_FILES = ['AppleRootCA-G3.cer', 'AppleRootCA-G2.cer'];

// Online checks hit Apple's OCSP responder to detect certificate revocation on
// every call. Off here: it adds a network round-trip (and a new failure mode)
// to a hot path, and a revoked *transaction* is already surfaced by the
// decoded payload's revocationDate, which is what a refund actually sets.
const ENABLE_ONLINE_CHECKS = false;

const isConfigured = () =>
  !!env.apple.bundleId && Number.isInteger(env.apple.appId) && loadRootCerts().length > 0;

let cachedCerts = null;
/**
 * Reads the Apple root certificates once and caches them. Returns [] (never
 * throws) when the directory or files are missing, so isConfigured() can report
 * the integration as simply unavailable instead of crashing the boot.
 */
const loadRootCerts = () => {
  if (cachedCerts) return cachedCerts;

  const dir = path.isAbsolute(env.apple.rootCertDir)
    ? env.apple.rootCertDir
    : path.join(process.cwd(), env.apple.rootCertDir);

  const certs = [];
  for (const file of ROOT_CERT_FILES) {
    try {
      certs.push(fs.readFileSync(path.join(dir, file)));
    } catch (err) {
      // A missing root cert leaves the integration unconfigured rather than
      // half-working; only log, never throw.
      console.error(`[Apple] root certificate ${file} not found in ${dir} — Apple IAP disabled`);
    }
  }

  cachedCerts = certs;
  return certs;
};

const verifiers = {};
/**
 * Builds (and caches) a SignedDataVerifier bound to one environment. appAppleId
 * is required by the library for Production and ignored for Sandbox.
 */
const verifierFor = (environment) => {
  if (verifiers[environment]) return verifiers[environment];

  const verifier = new SignedDataVerifier(
    loadRootCerts(),
    ENABLE_ONLINE_CHECKS,
    environment,
    env.apple.bundleId,
    environment === Environment.PRODUCTION ? env.apple.appId : undefined
  );

  verifiers[environment] = verifier;
  return verifier;
};

// Production first, then Sandbox — see the file header for why both.
const ENVIRONMENTS = [Environment.PRODUCTION, Environment.SANDBOX];

/**
 * Verifies and decodes a StoreKit 2 signed transaction (JWS). Returns the
 * decoded payload and the environment that matched. Throws (the last
 * VerificationException) if neither environment verifies it.
 */
const verifyTransaction = async (signedTransaction) => {
  let lastError;
  for (const environment of ENVIRONMENTS) {
    try {
      const payload = await verifierFor(environment).verifyAndDecodeTransaction(signedTransaction);
      return { payload, environment };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
};

/**
 * Decodes a signed transaction that is already known to belong to `environment`
 * — specifically the one embedded in a verified notification's
 * `data.signedTransactionInfo`. Uses that environment's verifier directly so a
 * Sandbox refund notification decodes its Sandbox transaction, not Production.
 */
const decodeTransaction = async (signedTransaction, environment) =>
  verifierFor(environment).verifyAndDecodeTransaction(signedTransaction);

/**
 * Verifies and decodes an App Store Server Notification V2 (JWS). Same
 * Production → Sandbox fallback as verifyTransaction. Returns the decoded
 * notification payload and the environment that matched.
 */
const verifyNotification = async (signedPayload) => {
  let lastError;
  for (const environment of ENVIRONMENTS) {
    try {
      const payload = await verifierFor(environment).verifyAndDecodeNotification(signedPayload);
      return { payload, environment };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
};

module.exports = {
  isConfigured,
  verifyTransaction,
  decodeTransaction,
  verifyNotification,
};
