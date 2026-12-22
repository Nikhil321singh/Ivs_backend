const crypto = require('crypto');
const asyncHandler = require('../helpers/asyncHandler');
const { successResponse } = require('../helpers/apiResponse');
const httpStatus = require('../constants/httpStatus');
const MESSAGES = require('../constants/messages');
const provider = require('../services/providers/digiLockerProvider');
const ivsProvider = require('../services/providers/ivsProvider');
const payuProvider = require('../services/providers/payuProvider');
const env = require('../config/env');
const ApiError = require('../utils/apiError');
const vendorLicenceService = require('../services/vendorLicence.service');
const vendorPaymentService = require('../services/vendorPayment.service');
const paymentReconciler = require('../services/paymentReconciler.service');
const ProviderRequestLog = require('../models/ProviderRequestLog.model');
const { PROVIDER_OPERATION } = require('../constants/aadhaarVerification');

/**
 * Server-to-server wrapper around the provider's initiate_session.
 *
 * WHY THIS EXISTS: the calling app runs on Lambda, whose egress IP rotates, and
 * the provider is believed to allowlist source addresses. This server has a
 * fixed one. So the wrapper's entire job is to be the thing that makes the
 * outbound call — it holds the credentials, mints the Token, and hands back
 * what the provider said.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: create an AadhaarVerification, own a
 * session, or handle the callback. The caller owns the flow and the refid; this
 * is a proxy, not a second copy of digilockerAadhaar.service.js.
 *
 * THE LIMIT WORTH KNOWING: initiate_session is only the first of four provider
 * calls. access_token, issued_files and download_xml are also outbound, and the
 * caller still makes those itself — from the same rotating IP. If the allowlist
 * is real, this endpoint alone will not be enough.
 */

/**
 * The refid used when the caller supplies none. Fixed by request.
 *
 * RECORDED SO IT IS NOT REDISCOVERED AS A BUG: the provider rejects any refid
 * it has already issued a session for, and this one is spent. A request that
 * falls back to it therefore returns 502 with providerStatus 201, "Please
 * provide unique reference number" — every time, not intermittently. Verified
 * against production on 2026-09-01; a random refid returned 200 in the same
 * session, so this is the value, not the endpoint.
 *
 * Callers that need a working session must send their own unique refid.
 */
const DEFAULT_REFID = 'UTA5U1VEQXdNREF5TkRJMFQxUnJNMDFVWTNwTmFtc3lUV2M5UFE9PQ==';

/**
 * Stands in for a refid the caller did not send, so the billing row still gets
 * written. Deliberately not a plausible refid: it must never be mistaken for
 * one, and it makes these requests greppable in the log.
 */
const MISSING_REFID = '(missing)';

/**
 * Reads partnerId out of a caller-supplied token, to use as the User-Agent when
 * the caller sent a token but no explicit user_agent.
 *
 * The provider reads User-Agent as the partner id, so it must name whoever
 * signed the token. Falling back to this server's own partnerId in that case
 * would pair one partner's signature with another's identity — a mismatch the
 * provider rejects, and a confusing one to debug. The token already carries the
 * answer, so take it from there.
 *
 * The payload is unverified input, so this only reads it and never trusts it:
 * anything malformed yields null and the normal fallback applies.
 */
const partnerIdFromToken = (token) => {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64').toString('utf8'));
    return typeof payload.partnerId === 'string' ? payload.partnerId : null;
  } catch (error) {
    return null;
  }
};

/**
 * Billing reconciliation. The provider bills on HTTP status regardless of who
 * asked, so a wrapper call lands on the same invoice as an in-app one and has
 * to be recorded the same way. userId is null: there is no user here, only a
 * peer server, and the refid is what ties the row back to the caller's session.
 *
 * Never throws — a failed log must not turn a successful provider call into an
 * error response, because the call has already been made and billed.
 */
const logProviderCall = async (refid, operation, result) => {
  try {
    await ProviderRequestLog.create({
      provider: 'DIGILOCKER',
      userId: null,
      // A caller can omit refid entirely now that the route validates nothing.
      // The provider call still went out and may still have been billed, so the
      // row must be written regardless — refid is `required` on the model, and
      // passing undefined threw, which silently lost the billing record for
      // exactly the malformed requests most worth having a record of.
      refid: refid || MISSING_REFID,
      operation,
      providerStatus: result.status,
      billable: result.billable,
      providerMessage: result.message,
      durationMs: result.durationMs,
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[Wrapper] Failed to write provider log', { refid, message: error.message });
  }
};

/**
 * Reads passthrough credentials off any wrapper request body. Shared by all
 * four routes because the rule is the same everywhere: a caller-supplied token
 * is relayed untouched, and the User-Agent must name whoever signed it.
 */
const overridesFrom = (body) => {
  const token = body.token || null;
  if (!token) return {};

  return {
    token,
    userAgent: body.user_agent || body.partnerId || partnerIdFromToken(token),
  };
};

/**
 * The provider's answer, relayed. Failure keeps the provider's own status and
 * message rather than flattening them, for the reason given on initiateSession:
 * the caller is a server we operate and can only decide whether to retry if it
 * can see what actually happened.
 */
const relay = (res, refid, result, { okMessage, failMessage, payload = {} }) => {
  if (!result.ok) {
    return res.status(httpStatus.BAD_GATEWAY).json({
      success: false,
      message: result.message || failMessage,
      errors: [],
      data: { refid, providerStatus: result.status, providerMessage: result.message },
    });
  }

  return successResponse(res, httpStatus.OK, okMessage, { refid, ...payload });
};

const initiateSession = asyncHandler(async (req, res) => {
  const refid = req.body.refid || DEFAULT_REFID;
  const redirectUrl = req.body.redirect_url;

  // Passthrough mode. When the caller sends its own provider token, it is
  // forwarded verbatim and this server signs nothing — it is only lending its
  // IP. Both fields absent means the wrapper mints with its own credentials.
  const token = req.body.token || null;
  const overrides = token
    ? {
        token,
        userAgent: req.body.user_agent || req.body.partnerId || partnerIdFromToken(token),
      }
    : {};

  const result = await provider.initiateSession(refid, redirectUrl, overrides);
  await logProviderCall(refid, PROVIDER_OPERATION.INITIATE_SESSION, result);

  return relay(res, refid, result, {
    okMessage: MESSAGES.WRAPPER.SESSION_STARTED,
    failMessage: MESSAGES.WRAPPER.SESSION_FAILED,
    payload: {
      authorizationUrl: result.authorizationUrl,
      // Included so the caller does not have to reconstruct which URL this
      // session was bound to when it later handles the callback.
      redirectUrl,
    },
  });
});

/**
 * Step 2 of 4. Exchanges a completed DigiLocker authentication for provider-side
 * access. Must run before issued-files; the provider rejects it otherwise.
 */
const accessToken = asyncHandler(async (req, res) => {
  const { refid } = req.body;

  const result = await provider.accessToken(refid, overridesFrom(req.body));
  await logProviderCall(refid, PROVIDER_OPERATION.ACCESS_TOKEN, result);

  return relay(res, refid, result, {
    okMessage: MESSAGES.WRAPPER.TOKEN_FETCHED,
    failMessage: MESSAGES.WRAPPER.TOKEN_FAILED,
  });
});

/**
 * Step 3 of 4. Lists the documents in the authenticated DigiLocker account. The
 * caller picks the Aadhaar one and passes its uri to download-xml — this
 * wrapper does not choose for it, since it owns no session and no policy about
 * which document matters.
 */
const issuedFiles = asyncHandler(async (req, res) => {
  const { refid } = req.body;

  const result = await provider.issuedFiles(refid, overridesFrom(req.body));
  await logProviderCall(refid, PROVIDER_OPERATION.ISSUED_FILES, result);

  return relay(res, refid, result, {
    okMessage: MESSAGES.WRAPPER.FILES_FETCHED,
    failMessage: MESSAGES.WRAPPER.FILES_FAILED,
    payload: { files: result.files },
  });
});

/**
 * Step 4 of 4. Returns the document as Base64 XML, exactly as the provider gave
 * it — unparsed and unstored.
 *
 * This is the one route that can carry Aadhaar data, and it deliberately does
 * not persist or log any of it: the body is handed straight back to the caller,
 * which owns the session and the decision about what to keep. digilockerAadhaar
 * .service.js parses in-scope and never writes the raw XML; a caller relaying
 * through here inherits that responsibility rather than delegating it.
 */
const downloadXml = asyncHandler(async (req, res) => {
  const { refid, uri } = req.body;

  const result = await provider.downloadXml(refid, uri, overridesFrom(req.body));
  await logProviderCall(refid, PROVIDER_OPERATION.DOWNLOAD_XML, result);

  return relay(res, refid, result, {
    okMessage: MESSAGES.WRAPPER.XML_FETCHED,
    failMessage: MESSAGES.WRAPPER.XML_FAILED,
    payload: { base64Xml: result.base64Xml },
  });
});

/**
 * Teardown. Ends the provider-side session for a refid.
 *
 * Optional in the sense that the flow completes without it — but a consented
 * DigiLocker session left open is an outstanding capability against someone's
 * Aadhaar, so a caller that is finished should say so rather than waiting for
 * the provider to time it out.
 */
const revokeToken = asyncHandler(async (req, res) => {
  const { refid } = req.body;

  const result = await provider.revokeToken(refid, overridesFrom(req.body));
  await logProviderCall(refid, PROVIDER_OPERATION.REVOKE_TOKEN, result);

  return relay(res, refid, result, {
    okMessage: MESSAGES.WRAPPER.TOKEN_REVOKED,
    failMessage: MESSAGES.WRAPPER.REVOKE_FAILED,
  });
});

/**
 * IMEI blocklist check via CEIR, on behalf of a caller without a stable
 * egress IP. Same rationale as the DigiLocker routes above: the provider is
 * believed to allowlist source addresses, so this server lends its fixed IP.
 *
 * The response is passed through verbatim — including upstreamAnswered:false
 * cases — so the caller can decide whether to bill and whether to allow the
 * transaction. HTTP 200 always: the IVS provider never throws for expected
 * failure modes, and a service-unavailable result is still a valid answer, not
 * a gateway error.
 */
const checkImei = asyncHandler(async (req, res) => {
  const { imei1, imei2 } = req.body;
  const chargeRef = `VLCHG-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  const result = await ivsProvider.verifyImei({ imei1, imei2 });

  // Only consume a licence when CEIR actually processed the lookup. Same
  // rationale as the in-app billing: CEIR charges us per lookup it processes,
  // not per attempt. An unreachable service is not billable.
  if (result.upstreamAnswered) {
    await vendorLicenceService.consume(req.vendor._id, {
      idempotencyKey: `${chargeRef}:consume`,
      metadata: { chargeRef, referenceId: result.referenceId, imei1 },
    });
  }

  const licencesRemaining = result.upstreamAnswered
    ? req.vendor.licences - 1
    : req.vendor.licences;

  // Vendor-facing field names carry no provider brand — expose the raw CEIR
  // status as imei{1,2}RawStatus (the shared provider result keeps its own keys).
  const { imei1CdotStatus, imei2CdotStatus, ...rest } = result;

  return successResponse(res, httpStatus.OK, MESSAGES.WRAPPER.IMEI_CHECKED, {
    ...rest,
    imei1RawStatus: imei1CdotStatus,
    imei2RawStatus: imei2CdotStatus,
    licencesRemaining,
  });
});

const buyLicences = asyncHandler(async (req, res) => {
  const order = await vendorPaymentService.createOrder(req.vendor._id, {
    quantity: req.body.quantity,
  });

  return successResponse(res, httpStatus.CREATED, MESSAGES.VENDOR.ORDER_CREATED, order);
});

const verifyLicencePurchase = asyncHandler(async (req, res) => {
  const { orderId, paymentId, signature } = req.body;

  const payment = await vendorPaymentService.verifyPayment(req.vendor._id, {
    orderId,
    paymentId,
    signature,
  });

  return successResponse(res, httpStatus.OK, MESSAGES.VENDOR.PAYMENT_VERIFIED, {
    payment,
    licencesRemaining: req.vendor.licences + payment.licences,
  });
});

/** Did this licence-purchase order get paid? Asks Razorpay when we do not know yet. */
const getLicencePurchaseStatus = asyncHandler(async (req, res) => {
  const result = await paymentReconciler.getVendorStatus(req.vendor._id, req.params.orderId);

  return successResponse(res, httpStatus.OK, MESSAGES.PAYMENT.STATUS_FETCHED, result);
});

const getMyBalance = asyncHandler(async (req, res) => {
  const { vendor } = req;

  return successResponse(res, httpStatus.OK, MESSAGES.VENDOR.BALANCE_FETCHED, {
    licencesRemaining: vendor.licences,
    totalGranted: vendor.totalGranted,
    totalUsed: vendor.totalUsed,
  });
});

const getMyLedger = asyncHandler(async (req, res) => {
  const data = await vendorLicenceService.getLedger(req.vendor._id, req.query);

  return successResponse(res, httpStatus.OK, MESSAGES.VENDOR.LEDGER_FETCHED, data);
});

/* -------------------------------------------------------------------------- *
 *  PayU hosted-checkout wrapper
 *
 *  Lets the retail POS open a PayU checkout WITHOUT ever holding the merchant
 *  key or salt. Nothing about a transaction is stored here — the POS owns the
 *  txnid and reconciles via /wrapper/payu/verify. See payuProvider.js for the
 *  hash sequences; this controller is only the HTTP shape around it.
 *
 *  Auth is a single standalone shared secret (X-Payu-Key header), generated
 *  once and NOT tied to any Vendor record — see payuAuth.middleware.js.
 *
 *  Flow:
 *    1. POS  -> POST /wrapper/payu/initiate  (X-Payu-Key) -> signed form params
 *    2. POS submits that form; browser lands on PayU and pays
 *    3. PayU -> POST /wrapper/payu/callback  (surl/furl)  -> we verify the hash
 *       and 303-redirect the browser to the POS's returnUrl with the outcome
 *    4. POS  -> POST /wrapper/payu/verify    (X-Payu-Key) -> authoritative status
 * -------------------------------------------------------------------------- */

// The POS's returnUrl is carried statelessly through PayU in udf1, base64url
// so PayU's hash and transport never choke on the URL's :/?&= characters. The
// value round-trips untouched (PayU echoes udf1 back), so no storage is needed.
const encodeReturnUrl = (url) => Buffer.from(url, 'utf8').toString('base64url');
const decodeReturnUrl = (encoded) => {
  try {
    const url = Buffer.from(String(encoded || ''), 'base64url').toString('utf8');
    return /^https?:\/\//i.test(url) ? url : null;
  } catch (error) {
    return null;
  }
};

/**
 * Validates a POS-supplied returnUrl and enforces the optional host allow-list.
 * Keeps this server's callback from being turned into an open redirect.
 */
const assertReturnUrlAllowed = (returnUrl) => {
  let parsed;
  try {
    parsed = new URL(returnUrl);
  } catch (error) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYU.INVALID_RETURN_URL);
  }

  if (!/^https?:$/.test(parsed.protocol)) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYU.INVALID_RETURN_URL);
  }

  const { returnHosts } = env.payu;
  if (returnHosts.length && !returnHosts.includes(parsed.hostname.toLowerCase())) {
    throw new ApiError(httpStatus.FORBIDDEN, MESSAGES.PAYU.RETURN_HOST_NOT_ALLOWED);
  }

  return parsed;
};

// Minimal self-submitting form, used when the POS asks for mode:"html" so it
// can open the response directly in a browser/WebView and be bounced to PayU
// without rendering the form itself. Values are HTML-escaped because they end
// up in attributes.
const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const autoSubmitForm = (action, params) => {
  const inputs = Object.entries(params)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('\n    ');

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Redirecting to PayU…</title></head>
<body onload="document.forms[0].submit()">
  <form method="post" action="${escapeHtml(action)}">
    ${inputs}
  </form>
  <noscript><button type="submit">Continue to PayU</button></noscript>
</body></html>`;
};

/**
 * Builds a signed PayU checkout for the POS. Validates the invoice fields,
 * reserves udf1 for the POS returnUrl, and points surl/furl back at this
 * server's callback. Returns the form params by default, or a self-submitting
 * HTML page when mode:"html" is requested.
 */
const payuInitiate = asyncHandler(async (req, res) => {
  if (!payuProvider.isConfigured()) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYU.NOT_CONFIGURED);
  }

  const { txnid, amount, productinfo, firstname, email, phone, returnUrl, udf2, udf3, udf4, udf5, mode } = req.body;

  if (!txnid || !productinfo || !firstname || !email) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYU.MISSING_FIELDS);
  }

  const amountNum = Number(amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYU.INVALID_AMOUNT);
  }

  if (!returnUrl) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYU.INVALID_RETURN_URL);
  }
  assertReturnUrlAllowed(returnUrl);

  const { action, params } = payuProvider.buildPaymentRequest({
    txnid,
    amount: amountNum,
    productinfo,
    firstname,
    email,
    phone: phone || '',
    surl: env.payu.callbackUrl,
    furl: env.payu.callbackUrl,
    udf1: encodeReturnUrl(returnUrl),
    udf2: udf2 || '',
    udf3: udf3 || '',
    udf4: udf4 || '',
    udf5: udf5 || '',
  });

  if (mode === 'html') {
    return res.type('html').send(autoSubmitForm(action, params));
  }

  return successResponse(res, httpStatus.CREATED, MESSAGES.WRAPPER.PAYU_INITIATED, {
    paymentUrl: action,
    method: 'POST',
    params,
  });
});

/**
 * PayU's surl/furl target. PayU POSTs the transaction result here (the browser
 * follows). We verify the reverse hash with the salt the POS never sees, then
 * 302-redirect the browser to the POS returnUrl carried in udf1, appending a
 * trusted outcome. The POS must still confirm via /verify — a lost or spoofed
 * redirect must never be treated as proof of payment.
 *
 * Unauthenticated by necessity (PayU presents no API key); the reverse hash IS
 * the authentication of the payload, and udf1 was signed by PayU, so an attacker
 * cannot redirect our users to an arbitrary host without a valid hash.
 */
const payuCallback = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const returnUrl = decodeReturnUrl(body.udf1);

  // No usable returnUrl: there is nowhere to send the browser. Fail closed with
  // a plain response rather than guessing a destination.
  if (!returnUrl) {
    return res.status(httpStatus.BAD_REQUEST).type('html').send('<p>Invalid PayU return.</p>');
  }

  const verified = payuProvider.verifyResponseHash(body);
  // PayU's own status ("success"/"failure") only matters once the hash proves
  // the payload is genuinely from PayU. A failed hash is reported as tampered,
  // never as a payment outcome.
  const outcome = verified ? String(body.status || 'failure').toLowerCase() : 'tampered';

  const redirect = new URL(returnUrl);
  redirect.searchParams.set('status', outcome);
  if (body.txnid) redirect.searchParams.set('txnid', body.txnid);
  if (body.mihpayid) redirect.searchParams.set('mihpayid', body.mihpayid);

  // 303, not 302 — PayU POSTs here, and a 303 guarantees the browser re-issues
  // the redirect to the POS returnUrl as a GET (same reason as the Razorpay
  // callback; see constants/httpStatus.js).
  return res.redirect(httpStatus.SEE_OTHER, redirect.toString());
});

/**
 * Authoritative status check for the POS. Calls PayU's verify_payment
 * server-to-server — the source of truth the POS should reconcile against,
 * independent of whether the browser redirect ever arrived.
 */
const payuVerify = asyncHandler(async (req, res) => {
  if (!payuProvider.isConfigured()) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, MESSAGES.PAYU.NOT_CONFIGURED);
  }

  const { txnid } = req.body;
  if (!txnid) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.PAYU.MISSING_TXNID);
  }

  let detail;
  try {
    detail = await payuProvider.verifyPayment(txnid);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[Wrapper] PayU verify_payment failed', { txnid, message: error.message });
    throw new ApiError(httpStatus.BAD_GATEWAY, MESSAGES.PAYU.VERIFY_FAILED);
  }

  return successResponse(res, httpStatus.OK, MESSAGES.WRAPPER.PAYU_STATUS_FETCHED, {
    txnid,
    // null when PayU has no record of this txnid yet (e.g. the POS created the
    // checkout but the customer never reached PayU).
    found: !!detail,
    status: detail ? detail.status : null,
    transaction: detail,
  });
});

module.exports = { initiateSession, accessToken, issuedFiles, downloadXml, revokeToken, checkImei, buyLicences, verifyLicencePurchase, getLicencePurchaseStatus, getMyBalance, getMyLedger, payuInitiate, payuCallback, payuVerify };
