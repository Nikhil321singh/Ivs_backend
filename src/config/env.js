const crypto = require('crypto');
const dotenv = require('dotenv');

dotenv.config();

const REQUIRED_ENV_VARS = [
  'MONGODB_URI',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'MSG91_AUTH_KEY',
  'MSG91_FLOW_ID',
];

/**
 * Firebase service-account credentials, supplied either as three separate
 * variables or as the whole downloaded JSON in one.
 *
 * The JSON form exists because the private key is a multi-line PEM, and most
 * hosting dashboards (Render, PM2 ecosystem files) mangle multi-line values on
 * paste. Base64 of that JSON is accepted for the same reason. Never throws: bad
 * credentials must leave FCM merely unconfigured — notifications still persist
 * to the in-app inbox — rather than stop the server from booting.
 */
const parseFcmServiceAccount = () => {
  const raw = (process.env.FCM_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return {};

  try {
    const json = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(
      '[FCM] FCM_SERVICE_ACCOUNT_JSON is neither JSON nor base64-encoded JSON — ignoring it. ' +
        'Push notifications stay disabled until it is fixed.'
    );
    return {};
  }
};

const fcmServiceAccount = parseFcmServiceAccount();

const missingVars = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);

if (missingVars.length > 0) {
  // eslint-disable-next-line no-console
  console.error(`Missing required environment variables: ${missingVars.join(', ')}`);
  process.exit(1);
}

// Public origin of this API, trailing slash stripped so it can be concatenated
// safely (the Razorpay checkout callback URL is built from it).
const apiBaseUrl = (process.env.API_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT, 10) || 5000,
  apiBaseUrl,

  mongodbUri: process.env.MONGODB_URI,

  clientUrl: process.env.CLIENT_URL || 'http://localhost:3000',

  // Origin(s) of the admin console (the separate ivs-admin-frontend site).
  // Added to the CORS allow-list in app.js. Comma-separated, because Vercel
  // gives every preview deployment its own hostname, so production and a
  // preview need to be allowed at once:
  //   ADMIN_URL=https://ivs-admin-frontend.vercel.app,https://ivs-admin-frontend-git-dev-you.vercel.app
  // Origins only — scheme + host, no path and no trailing slash, since these
  // are compared against the browser's Origin header verbatim.
  adminUrls: (process.env.ADMIN_URL || '')
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean),

  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET,
    accessExpiry: process.env.JWT_ACCESS_EXPIRY || '1h',
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    refreshExpiry: process.env.JWT_REFRESH_EXPIRY || '30d',
  },

  // Admin portal sessions. Falls back to the user access secret so the portal
  // works without extra config, but admin tokens carry a `typ: "admin"` claim
  // that the admin middleware requires and user tokens never have — so a user
  // token can't be replayed against admin routes either way. Set a distinct
  // ADMIN_JWT_SECRET in production to keep the two blast radii separate.
  adminJwt: {
    // Never the raw user access secret. If ADMIN_JWT_SECRET is unset we derive
    // a distinct key from it instead, so admin and user tokens are always
    // signed with different material even when nothing extra is configured —
    // an operator who forgets the variable still gets separation rather than a
    // silent single point of failure.
    //
    // Deriving (rather than requiring the variable) is deliberate: making it
    // mandatory would stop an already-deployed server from booting after an
    // upgrade. Set an explicit ADMIN_JWT_SECRET in production anyway, so that
    // rotating one secret does not rotate the other.
    secret:
      process.env.ADMIN_JWT_SECRET ||
      crypto
        .createHmac('sha256', process.env.JWT_ACCESS_SECRET || '')
        .update('ivs:admin-token:v1')
        .digest('hex'),
    // True only when a dedicated secret was supplied; server.js warns otherwise.
    isDedicated: !!process.env.ADMIN_JWT_SECRET,
    expiry: process.env.ADMIN_JWT_EXPIRY || '12h',
  },

  msg91: {
    authKey: process.env.MSG91_AUTH_KEY,
    flowId: process.env.MSG91_FLOW_ID,
    baseUrl: process.env.MSG91_BASE_URL || 'https://control.msg91.com/api/v5',
    otpLength: parseInt(process.env.MSG91_OTP_LENGTH, 10) || 6,
    otpExpiryMinutes: parseInt(process.env.MSG91_OTP_EXPIRY_MINUTES, 10) || 5,
  },

  // Login OTP test mode. Numbers listed here sign in with a fixed OTP and no
  // SMS is sent — needed because app store reviewers cannot receive an Indian
  // SMS, and useful for QA. Deliberately env-driven rather than an admin-console
  // toggle: a fixed OTP is a login bypass, so flipping it must require server
  // access, not just an admin session. OFF unless OTP_TEST_MODE is exactly
  // "true"; server.js warns loudly at boot while it is on.
  otpTest: {
    enabled: process.env.OTP_TEST_MODE === 'true',
    otp: process.env.OTP_TEST_OTP || '123456',
    numbers: (process.env.OTP_TEST_NUMBERS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  },

  // Aadhaar e-KYC via the GREST wrapper around Paysprint's UIDAI OTP API.
  // Not in REQUIRED_ENV_VARS (unlike MSG91) since these aren't provisioned
  // yet — validated lazily in aadhaarProvider.js instead, so the server can
  // still boot without them.
  grestWrapper: {
    baseUrl: process.env.GREST_WRAPPER_BASE_URL || 'https://grest.agbe.in/api',
    authToken: process.env.GREST_WRAPPER_AUTH_TOKEN,
  },
  paysprint: {
    partnerId: process.env.PAYSPRINT_PARTNER_ID,
    // Signs the JWT. Structurally this is b64(CORP_ID + b64(secret)) — the
    // value the DigiLocker documentation calls "JWT KEY".
    jwtKey: process.env.PAYSPRINT_AUTHORISED_KEY,
    // The `Authorisedkey` request header, which the provider issues as a
    // SEPARATE value — structurally b64(secret + CORP_ID).
    //
    // NO FALLBACK, deliberately. This used to fall back to the JWT key so that
    // "nothing breaks" before the real value was provisioned; in fact it broke
    // everything. The DigiLocker doc marks this header "UAT Only", and
    // production rejects a WRONG value while accepting an ABSENT one — with the
    // thoroughly misleading message "Invalid user.<caller ip>", which reads like
    // an IP-whitelisting failure and sent us chasing the wrong problem for a
    // while. Omitting the header beats guessing at it: leave this unset unless
    // Paysprint has issued the real value.
    authorisedKey: process.env.PAYSPRINT_AUTHORISEDKEY,
    // SprintVerify's own base URL, used by the DigiLocker flow, which calls the
    // provider directly rather than through the GREST wrapper above.
    //   UAT  https://uat.paysprint.in/sprintverify-uat/api/v1/verification
    //   PROD https://api.verifya2z.com/api/v1/verification
    // The UAT host serves the OTP e-KYC product only. DigiLocker has NO UAT
    // endpoint — it is live on PROD alone, so every DigiLocker call is made
    // against production and a successful one is billed. There is also no
    // AADHAAR_TEST_MODE bypass for it: that switch keys off the Aadhaar number
    // (see aadhaarProvider.js), which the DigiLocker flow never collects.
    // No default: an unset value must fail loudly at call time rather than
    // silently pointing a production deployment at UAT (or the reverse).
    baseUrl: process.env.PAYSPRINT_BASE_URL,
  },

  // DigiLocker Aadhaar verification. Shares the Paysprint/SprintVerify
  // credentials above — the same partnerId signs the JWT for every SprintVerify
  // product. `redirectUrl` is where DigiLocker sends the user's browser once
  // they finish authenticating; providers normally require it to be registered
  // with them, so it must match what was whitelisted for this environment.
  digilocker: {
    redirectUrl:
      process.env.DIGILOCKER_REDIRECT_URL ||
      `${process.env.API_BASE_URL || ''}/api/v1/user/aadhaar/digilocker/callback`,
    // Where the browser is sent after the callback finishes, carrying only the
    // verification id. Falls back to the app's client URL.
    appReturnUrl: process.env.DIGILOCKER_APP_RETURN_URL || process.env.CLIENT_URL,
    // A session is useless once the user has wandered off; TTL-purged after this.
    sessionTtlMinutes: parseInt(process.env.DIGILOCKER_SESSION_TTL_MINUTES || '15', 10),
  },

  // Server-to-server wrapper around the provider's DigiLocker endpoints, for
  // callers that cannot present a stable source IP — the Lambda app, whose
  // egress address rotates. It exists ONLY to lend those callers this server's
  // fixed IP: it mints the provider Token, forwards the call, and returns the
  // provider's answer. No session is stored and no Aadhaar data passes through
  // it, which is what keeps it a proxy rather than a second implementation of
  // the flow in digilockerAadhaar.service.js.
  //
  // The route is deliberately UNAUTHENTICATED — the caller supplies everything
  // in the body and presents no user, JWT or shared secret. See
  // routes/wrapper.routes.js for what that costs.
  //
  // `allowedRedirectHosts` is the one bound available: it restricts where a
  // session may send the browser after consent, so an uninvited caller cannot
  // point a real Aadhaar consent flow at a host they control. Empty means
  // unrestricted, which is the default.
  digilockerWrapper: {
    allowedRedirectHosts: (process.env.DIGILOCKER_WRAPPER_REDIRECT_HOSTS || '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  },

  // DigiLocker test mode: runs the whole session state machine without calling
  // SprintVerify at all, returning a fixed identity. Exists because DigiLocker
  // has no UAT endpoint AND the provider gates on source IP, so a client cannot
  // exercise this flow until production credentials and a whitelisted server IP
  // are both in place — see scripts/check-digilocker.js.
  //
  // This is a KYC bypass: with it on, anyone who can call /start can mark an
  // account Aadhaar-verified without proving anything. Deliberately env-driven
  // like OTP_TEST_MODE and AADHAAR_TEST_MODE so enabling it needs server
  // access, not an admin session. OFF unless DIGILOCKER_TEST_MODE is exactly
  // "true", and server.js warns loudly at boot while it is on.
  digilockerTest: {
    enabled: process.env.DIGILOCKER_TEST_MODE === 'true',
    name: process.env.DIGILOCKER_TEST_NAME || 'Test User',
    dateOfBirth: process.env.DIGILOCKER_TEST_DOB || '01-01-1990',
    gender: process.env.DIGILOCKER_TEST_GENDER || 'M',
    maskedAadhaar: process.env.DIGILOCKER_TEST_MASKED_AADHAAR || 'XXXX-XXXX-1234',
  },

  // Aadhaar test mode: lets a fixed list of sandbox Aadhaar numbers verify with
  // a fixed OTP without calling Paysprint/UIDAI at all. Exists so the mobile and
  // web clients can exercise the full KYC flow before provider credentials are
  // live. OFF unless AADHAAR_TEST_MODE is exactly "true" — see the startup
  // warning in server.js, and never enable it on a real production deployment.
  aadhaarTest: {
    enabled: process.env.AADHAAR_TEST_MODE === 'true',
    otp: process.env.AADHAAR_TEST_OTP || '123456',
    numbers: (process.env.AADHAAR_TEST_NUMBERS || '999999990019')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  },

  // IMEI blocklist verification via C-DOT's CEIR (Sanchar Saathi) API.
  // Same lazy-validation approach as Paysprint above.
  cdotIvs: {
    baseUrl: (process.env.CDOT_IVS_BASE_URL || '').replace(/\/+$/, ''),
    username: process.env.CDOT_IVS_USERNAME,
    password: process.env.CDOT_IVS_PASSWORD,
  },

  // Razorpay token top-ups. Lazy-validated in razorpayProvider.js (same as
  // Paysprint/C-DOT) so the server still boots before they're provisioned.
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID,
    keySecret: process.env.RAZORPAY_KEY_SECRET,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
    apiBaseUrl: (process.env.RAZORPAY_API_BASE_URL || 'https://api.razorpay.com/v1').replace(/\/+$/, ''),
    // Where Razorpay Checkout POSTs the result when it runs in redirect mode
    // (required for the Capacitor WebView flow — see payment.service.js).
    // Must be publicly reachable, so it is derived from API_BASE_URL unless
    // overridden explicitly.
    callbackUrl: (
      process.env.RAZORPAY_CALLBACK_URL || `${apiBaseUrl}/api/v1/wallet/topup/callback`
    ).replace(/\/+$/, ''),
    // Where the WebView is sent after we have processed that callback. Set it
    // to a deep link the app intercepts (e.g. ivsapp://payment/result); when
    // unset we fall back to a plain result page served by this API, which the
    // app can just as well detect by URL.
    webviewReturnUrl: (process.env.RAZORPAY_WEBVIEW_RETURN_URL || '').replace(/\/+$/, ''),
  },

  // Apple In-App Purchase (StoreKit 2) wallet top-ups on iOS. Lazy-validated in
  // services/providers/appleProvider.js (same as Razorpay/PayU) so the server
  // still boots before these are provisioned — the Apple endpoints simply report
  // NOT_CONFIGURED until then.
  apple: {
    // Must match the app's bundle id in App Store Connect. The signed
    // transaction is rejected if its bundleId does not equal this.
    bundleId: process.env.APPLE_BUNDLE_ID || 'com.grest.grestpartners',
    // Numeric App Store app id ("Apple ID" on the App Information page). REQUIRED
    // for the Production verifier — the Apple library throws without it — and
    // used to authenticate production notifications. Parsed to a Number because
    // the library compares it against the numeric appAppleId in the payload.
    appId: process.env.APPLE_APP_ID ? parseInt(process.env.APPLE_APP_ID, 10) : undefined,
    // Directory holding Apple's root certificates (DER .cer files) used to
    // verify the JWS certificate chain. Ship AppleRootCA-G3.cer and
    // AppleRootCA-G2.cer here (see certs/apple/README.md).
    rootCertDir: process.env.APPLE_ROOT_CERT_DIR || 'certs/apple',
  },

  // PayU (classic key+salt hosted checkout), used only by the server-to-server
  // /wrapper/payu/* endpoints that let our retail POS open a PayU checkout
  // WITHOUT ever seeing the merchant key or salt. Lazy-validated in
  // payuProvider.js (same as Razorpay) so the server still boots before these
  // are provisioned.
  //
  // The whole point of the wrapper is that `key` and `salt` never leave this
  // server: the POS sends invoice details, this server signs the request and
  // verifies PayU's response hash. Nothing about a transaction is stored here —
  // the POS owns the txnid and reconciles via /wrapper/payu/verify.
  payu: {
    key: process.env.PAYU_MERCHANT_KEY,
    salt: process.env.PAYU_MERCHANT_SALT,
    // Standalone shared secret the POS presents (X-Payu-Key header) to reach the
    // signing endpoints. Generated ONCE and set here — deliberately NOT a Vendor
    // record: there is no per-caller identity, licence, or database row behind
    // it, just one key the POS holds and this server compares in constant time.
    // Unset = the authenticated PayU endpoints refuse every request (fail shut).
    wrapperKey: process.env.PAYU_WRAPPER_KEY,
    // Classic hosted-checkout form target. Test and production are different
    // hosts, so this is driven entirely by PAYU_MODE — a wrong mode pairs a
    // live key with the test host (or the reverse) and every call 500s with an
    // opaque PayU error, so we make the choice explicit rather than guess.
    //   test  -> https://test.payu.in/_payment
    //   prod  -> https://secure.payu.in/_payment
    mode: process.env.PAYU_MODE === 'production' ? 'production' : 'test',
    // Where PayU POSTs the result (surl/furl both point here). Must be publicly
    // reachable; derived from API_BASE_URL unless overridden. The POS never
    // sees this — it supplies its own returnUrl, which this endpoint redirects
    // the browser to once the response hash checks out.
    callbackUrl: (
      process.env.PAYU_CALLBACK_URL || `${apiBaseUrl}/api/v1/wrapper/payu/callback`
    ).replace(/\/+$/, ''),
    // Optional allow-list of hosts a POS returnUrl may point at, comma-separated
    // (host only, no scheme/path), mirroring the DigiLocker wrapper. Prevents
    // this server's callback being turned into an open redirect. Unset = any
    // host allowed (fine while the only caller is our own trusted POS).
    returnHosts: (process.env.PAYU_RETURN_HOSTS || '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  },

  // Third-party device-diagnosis provider. Lazy-validated in
  // diagnoseProvider.js. Contract TBD — see services/providers/diagnoseProvider.js.
  diagnose: {
    baseUrl: (process.env.DIAGNOSE_BASE_URL || '').replace(/\/+$/, ''),
    apiKey: process.env.DIAGNOSE_API_KEY,
  },

  // Anthropic (Claude) — powers the in-app "Gia" assistant's free-text answers.
  // Lazy-validated in assistant.service.js like the other providers, so the
  // server boots fine before the key is provisioned (the assistant simply
  // refuses free-text questions until it is set). The key MUST live here on the
  // server only — never shipped in the mobile app, where it could be extracted
  // from the bundle and abused. `model` is env-tunable so cost/quality can be
  // changed without a deploy (sonnet is the default balance; set
  // ANTHROPIC_MODEL=claude-opus-4-8 for the most capable, or a haiku id for the
  // cheapest).
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY,
    baseUrl: (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, ''),
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6',
    version: process.env.ANTHROPIC_VERSION || '2023-06-01',
    maxTokens: parseInt(process.env.ANTHROPIC_MAX_TOKENS, 10) || 1024,
  },

  // Firebase Cloud Messaging (HTTP v1). Credentials come from the Firebase
  // console -> Project settings -> Service accounts -> "Generate new private
  // key". Lazy-validated in services/providers/fcmProvider.js like the other
  // providers, so the server boots fine before they are provisioned — pushes
  // are simply skipped while the in-app inbox keeps working.
  //
  // We speak the REST API directly (axios + a signed JWT, exactly like the
  // Paysprint integration) rather than pulling in firebase-admin, which drags
  // in gRPC and a large dependency tree for two HTTP calls.
  fcm: {
    projectId: process.env.FCM_PROJECT_ID || fcmServiceAccount.project_id,
    clientEmail: process.env.FCM_CLIENT_EMAIL || fcmServiceAccount.client_email,
    // A PEM has real newlines; .env files cannot, so "\n" escapes are the
    // conventional encoding and are unescaped back here.
    privateKey: (process.env.FCM_PRIVATE_KEY || fcmServiceAccount.private_key || '').replace(
      /\\n/g,
      '\n'
    ),
    // Android 8+ ignores a notification whose channel does not exist on the
    // device, so this must match the channel the app creates at startup.
    androidChannelId: process.env.FCM_ANDROID_CHANNEL_ID || 'ivs_default',
    // Ask FCM to validate the request without delivering anything. Useful for
    // rehearsing a broadcast against production credentials.
    dryRun: process.env.FCM_DRY_RUN === 'true',
    // How many token sends are in flight at once. HTTP v1 has no multicast
    // endpoint — every device is its own request — so this bounds the fan-out
    // of a broadcast instead of opening one socket per user.
    concurrency: parseInt(process.env.FCM_CONCURRENCY, 10) || 20,
  },

  // App version gate for the mobile clients. Values here are only the fallback
  // used before an operator saves a release in the admin console; the stored
  // AppVersion row wins once it exists.
  appUpdate: {
    androidStoreUrl:
      process.env.APP_ANDROID_STORE_URL ||
      'https://play.google.com/store/apps/details?id=in.grest.ivs',
    iosStoreUrl: process.env.APP_IOS_STORE_URL || 'https://apps.apple.com/app/id0000000000',
  },

  defaultCountryCode: process.env.DEFAULT_COUNTRY_CODE || '+91',

  upload: {
    maxSizeMb: parseInt(process.env.UPLOAD_MAX_SIZE_MB, 10) || 5,
  },

  // Image/file storage. `driver` selects which provider backs uploads (AWS S3
  // today); swap it and add the matching credentials block to change backends
  // with no code changes. See services/providers/storageProvider.js for the
  // driver contract.
  // Blancco Mobile Diagnostics. Used ONLY when an admin adds a device from the
  // portal: the IMEI is looked up against reports Blancco's app already
  // uploaded. Kept separate from `diagnose` above because that slot belongs to
  // the customer-facing diagnosis flow, which is a different integration.
  blancco: {
    baseUrl: process.env.BLANCCO_BASE_URL || 'https://api.eu-west-1.blancco.cloud/v1',
    apiKey: process.env.BLANCCO_API_KEY,
  },

  // Auctions. The sweep closes finished auctions and lapses unpaid sales; how
  // often it runs only affects how promptly a winner is told, never whether a
  // bid can land on a closed auction (that is enforced per request).
  auction: {
    sweepIntervalMs: parseInt(process.env.AUCTION_SWEEP_INTERVAL_MS || '30000', 10),
  },

  storage: {
    driver: process.env.STORAGE_DRIVER || 's3',
    imageFolder: process.env.STORAGE_IMAGE_FOLDER || 'ivs/profile',
    // Auction device photos live under their own prefix: they are public
    // listing images with a different lifecycle to profile/KYC pictures, and
    // keeping them apart means a bucket policy can treat them differently.
    auctionFolder: process.env.STORAGE_AUCTION_FOLDER || 'ivs/auctions',
  },

  // AWS S3 (used when STORAGE_DRIVER=s3 — the default). No static access keys:
  // the backend signs in a shared Cognito User Pool service account to get an ID
  // token, which the Identity Pool exchanges for temporary S3 credentials — the
  // same model as the web client (src/lib/amplify.js). identityPoolRegion falls
  // back to the bucket region. Lazy-validated in s3Provider.isConfigured().
  s3: {
    region: process.env.AWS_REGION,
    bucket: process.env.AWS_S3_BUCKET,
    identityPoolId: process.env.AWS_COGNITO_IDENTITY_POOL_ID,
    identityPoolRegion: process.env.AWS_COGNITO_REGION || process.env.AWS_REGION,
    userPoolId: process.env.AWS_COGNITO_USER_POOL_ID,
    userPoolClientId: process.env.AWS_COGNITO_USER_POOL_WEB_CLIENT_ID,
    svcUsername: process.env.AWS_COGNITO_SVC_USERNAME,
    svcPassword: process.env.AWS_COGNITO_SVC_PASSWORD,
  },

  isProduction: (process.env.NODE_ENV || 'development') === 'production',
};

module.exports = env;
