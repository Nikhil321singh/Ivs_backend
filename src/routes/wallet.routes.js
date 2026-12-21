const express = require('express');
const walletController = require('../controllers/wallet.controller');
const authenticate = require('../middleware/auth.middleware');
const validateRequest = require('../middleware/validateRequest.middleware');
const {
  topupOrderValidator,
  verifyPaymentValidator,
  verifyAppleTopupValidator,
} = require('../validators/wallet.validator');

const router = express.Router();

// NOTE: POST /wallet/webhook/razorpay is intentionally NOT defined here. It
// needs the raw request body for signature verification and is registered in
// app.js before express.json().

/**
 * @openapi
 * /wallet:
 *   get:
 *     tags: [Wallet]
 *     summary: Get the current user's token wallet (balance + lifetime stats)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Wallet fetched successfully }
 *       401: { description: Unauthorized }
 */
router.get('/', authenticate, walletController.getWallet);

/**
 * @openapi
 * /wallet/transactions:
 *   get:
 *     tags: [Wallet]
 *     summary: Paginated wallet ledger (credits and debits)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *     responses:
 *       200: { description: Transactions fetched successfully }
 *       401: { description: Unauthorized }
 */
router.get('/transactions', authenticate, walletController.getTransactions);

/**
 * @openapi
 * /wallet/topup/order:
 *   post:
 *     tags: [Wallet]
 *     summary: Create a Razorpay order to buy tokens (1 token = ₹1)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount]
 *             properties:
 *               amount: { type: integer, example: 100, description: "Amount in ₹" }
 *     responses:
 *       201: { description: Order created; open Razorpay Checkout with the returned orderId }
 *       422: { description: Validation failed }
 */
router.post('/topup/order', authenticate, topupOrderValidator, validateRequest, walletController.createTopupOrder);

/**
 * @openapi
 * /wallet/topup/verify:
 *   post:
 *     tags: [Wallet]
 *     summary: Verify a completed Razorpay payment and credit tokens (fast-path)
 *     description: Optional client-side confirmation. The webhook remains the source of truth; both are idempotent so tokens are credited exactly once.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [orderId, paymentId, signature]
 *             properties:
 *               orderId: { type: string, example: "order_XXXXXXXX" }
 *               paymentId: { type: string, example: "pay_XXXXXXXX" }
 *               signature: { type: string }
 *     responses:
 *       200: { description: Payment verified and tokens credited }
 *       400: { description: Invalid signature }
 *       404: { description: Order not found }
 */
router.post('/topup/verify', authenticate, verifyPaymentValidator, validateRequest, walletController.verifyPayment);

/**
 * @openapi
 * /wallet/payments/{orderId}/status:
 *   get:
 *     tags: [Wallet]
 *     summary: Was this Razorpay order paid? Call whenever the payment screen closes
 *     description: >
 *       Works for every Razorpay order (top-up, plan, auction, cart). If we do
 *       not have it as paid, Razorpay is asked directly and a captured payment
 *       is saved and fulfilled before replying. `paid` false can still turn
 *       true shortly after (UPI can take a moment) — ask again.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema: { type: string, example: "order_XXXXXXXX" }
 *     responses:
 *       200: { description: "Returns orderId, status, paid and payment, plus auction/auctions, credits or balance once paid" }
 *       404: { description: Order not found }
 */
router.get('/payments/:orderId/status', authenticate, walletController.getPaymentStatus);

/**
 * @openapi
 * /wallet/topup/apple/verify:
 *   post:
 *     tags: [Wallet]
 *     summary: Verify an Apple In-App Purchase (StoreKit 2) and credit tokens (iOS)
 *     description: >
 *       iOS sells wallet tokens through In-App Purchase (App Store guideline
 *       3.1.1), not Razorpay. The app buys a consumable with StoreKit 2 and
 *       posts the signed transaction (JWS) here; the server owns the product →
 *       token mapping and credits the mapped tokens exactly once. Fully
 *       idempotent — the app finishes the StoreKit purchase only after this
 *       succeeds and retries on every launch until then. A replay by the same
 *       user returns 200 with the current balance; the same transaction from a
 *       different account returns 409; a forged/invalid JWS, unknown product, or
 *       revoked transaction returns 400.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [signedTransaction]
 *             properties:
 *               signedTransaction:
 *                 type: string
 *                 description: The StoreKit 2 signed transaction JWS.
 *     responses:
 *       200: { description: Purchase verified and tokens credited (or already credited) }
 *       400: { description: Invalid transaction, unknown product, or revoked purchase }
 *       409: { description: This transaction has already been used by another account }
 */
router.post(
  '/topup/apple/verify',
  authenticate,
  verifyAppleTopupValidator,
  validateRequest,
  walletController.verifyApplePayment
);

/**
 * @openapi
 * /wallet/webhook/apple:
 *   post:
 *     tags: [Wallet]
 *     summary: App Store Server Notifications V2 (Apple refunds) — not called by the app
 *     description: >
 *       Public endpoint Apple calls server-to-server. The signed payload (JWS)
 *       authenticates itself, so there is no bearer token and no raw-body parser
 *       (unlike the Razorpay webhook). On a REFUND notification the matching
 *       top-up is flipped to REFUNDED and the tokens are clawed back (never
 *       below a zero balance). Every other notification type is acknowledged and
 *       ignored. Replies 200 to everything except an invalid signature (→ 400),
 *       because Apple retries anything that is not 200. Paste this URL into App
 *       Store Connect → App Information → App Store Server Notifications (V2),
 *       for both the Production and Sandbox URLs.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [signedPayload]
 *             properties:
 *               signedPayload:
 *                 type: string
 *                 description: The App Store Server Notification V2 signed payload (JWS).
 *     responses:
 *       200: { description: Notification processed (refund applied, or event ignored) }
 *       400: { description: Invalid signature }
 */
router.post('/webhook/apple', walletController.handleAppleWebhook);

/**
 * @openapi
 * /wallet/topup/callback:
 *   post:
 *     tags: [Wallet]
 *     summary: Razorpay redirect-mode callback (WebView flow) — not called by the app
 *     description: >
 *       Razorpay form-POSTs here when Checkout runs with `redirect: true`
 *       (required inside the WebView, alongside `webview_intent: true`).
 *       Public: there is no bearer token on this request, the checkout
 *       signature authenticates it. Verifies the signature, credits tokens,
 *       then 303-redirects to RAZORPAY_WEBVIEW_RETURN_URL (or the result page
 *       below) with `status`, `order_id` and `payment_id` query params for the
 *       app's WebView navigation listener to read.
 *     requestBody:
 *       required: true
 *       content:
 *         application/x-www-form-urlencoded:
 *           schema:
 *             type: object
 *             properties:
 *               razorpay_order_id: { type: string, example: "order_XXXXXXXX" }
 *               razorpay_payment_id: { type: string, example: "pay_XXXXXXXX" }
 *               razorpay_signature: { type: string }
 *     responses:
 *       303: { description: Redirect to the app return URL / result page }
 */
router.post('/topup/callback', walletController.handleTopupCallback);

/**
 * @openapi
 * /wallet/topup/result:
 *   get:
 *     tags: [Wallet]
 *     summary: Plain HTML landing page for the callback redirect
 *     description: Fallback destination used when RAZORPAY_WEBVIEW_RETURN_URL is not configured.
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [success, failed] }
 *     responses:
 *       200: { description: HTML result page }
 */
router.get('/topup/result', walletController.renderTopupResult);

module.exports = router;
