const express = require('express');
const adminController = require('../controllers/admin.controller');
const adminAuth = require('../middleware/adminAuth.middleware');
const validateRequest = require('../../middleware/validateRequest.middleware');
const { uploadAuctionPhotos } = require('../../middleware/upload.middleware');
const { adminLoginLimiter } = require('../../middleware/rateLimiter.middleware');
const {
  loginValidator,
  updateSettingsValidator,
  userIdParamValidator,
  sendNotificationValidator,
  campaignIdParamValidator,
  planIdParamValidator,
  createPlanValidator,
  updatePlanValidator,
  adjustCreditsValidator,
  adminAuctionIdParamValidator,
  takeDownAuctionValidator,
  lookupImeiValidator,
  createListingValidator,
  updateListingValidator,
  updateOrderValidator,
  presignedUrlValidator,
  confirmS3PhotoValidator,
  biddingKycIdParamValidator,
  rejectBiddingKycValidator,
  passBidValidator,
  recordNeftValidator,
  neftIdParamValidator,
  rejectNeftValidator,
  vendorIdParamValidator,
  createVendorValidator,
  updateVendorValidator,
  grantLicencesValidator,
} = require('../validators/admin.validator');
const {
  upsertAppVersionValidator,
  notifyUpdateValidator,
} = require('../../validators/appVersion.validator');

const router = express.Router();

/**
 * @openapi
 * /admin/login:
 *   post:
 *     tags: [Admin]
 *     summary: Sign in to the admin portal
 *     description: Email + password. Returns an admin JWT carrying typ=admin; user tokens are never accepted on /admin routes.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email: { type: string, example: "admin@grest.in" }
 *               password: { type: string, example: "••••••••" }
 *     responses:
 *       200: { description: Signed in }
 *       401: { description: Invalid email or password }
 */
router.post('/login', adminLoginLimiter, loginValidator, validateRequest, adminController.login);

/**
 * @openapi
 * /admin/me:
 *   get:
 *     tags: [Admin]
 *     summary: Current admin profile
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Profile fetched }
 */
router.get('/me', adminAuth, adminController.me);

/**
 * @openapi
 * /admin/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Dashboard counters
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Stats fetched }
 */
router.get('/stats', adminAuth, adminController.getStats);

/**
 * @openapi
 * /admin/settings:
 *   get:
 *     tags: [Admin]
 *     summary: Current runtime settings and their definitions
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Settings fetched }
 *   patch:
 *     tags: [Admin]
 *     summary: Update runtime settings
 *     description: Partial patch. Takes effect within seconds across the API without a restart. Turning aadhaarVerificationEnabled off makes Aadhaar optional on every endpoint.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               aadhaarVerificationEnabled: { type: boolean, example: false }
 *     responses:
 *       200: { description: Settings updated }
 *       422: { description: Unknown setting or wrong value type }
 */
router.get('/settings', adminAuth, adminController.getSettings);
router.patch(
  '/settings',
  adminAuth,
  updateSettingsValidator,
  validateRequest,
  adminController.updateSettings
);

/**
 * @openapi
 * /admin/transactions:
 *   get:
 *     tags: [Admin]
 *     summary: Wallet ledger across all users
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *       - { in: query, name: type, schema: { type: string, enum: [CREDIT, DEBIT] } }
 *       - { in: query, name: reason, schema: { type: string, example: FEATURE_CHARGE } }
 *     responses:
 *       200: { description: Transactions fetched }
 */
router.get('/transactions', adminAuth, adminController.listTransactions);

/**
 * @openapi
 * /admin/payments/summary:
 *   get:
 *     tags: [Admin]
 *     summary: Totals per payment purpose (top-up, plan, bidding, IMEI check, etc.) over a date range
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, schema: { type: string, example: 2026-01-01 } }
 *       - { in: query, name: to, schema: { type: string, example: 2026-12-31 } }
 *     responses:
 *       200: { description: Payments summary fetched }
 */
router.get('/payments/summary', adminAuth, adminController.getPaymentsSummary);

/**
 * @openapi
 * /admin/payments:
 *   get:
 *     tags: [Admin]
 *     summary: Detailed payment statement across all sources, with Razorpay IDs and payer details
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *       - { in: query, name: group, schema: { type: string, enum: [CASH, WALLET, CREDIT] } }
 *       - { in: query, name: status, schema: { type: string, enum: [PAID, FAILED, REFUNDED] } }
 *       - { in: query, name: method, schema: { type: string, enum: [RAZORPAY, BANK_IMPS] } }
 *       - { in: query, name: from, schema: { type: string, example: 2026-01-01 } }
 *       - { in: query, name: to, schema: { type: string, example: 2026-12-31 } }
 *     responses:
 *       200: { description: Payments statement fetched }
 */
router.get('/payments', adminAuth, adminController.listPaymentsDetailed);

/**
 * @openapi
 * /admin/imei-checks:
 *   get:
 *     tags: [Admin]
 *     summary: IMEI verification audit log across all users
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *       - { in: query, name: status, schema: { type: string, enum: [CLEAN, BLOCKED, STOLEN, UNKNOWN, ERROR] } }
 *     responses:
 *       200: { description: IMEI checks fetched }
 */
router.get('/imei-checks', adminAuth, adminController.listImeiChecks);

/**
 * @openapi
 * /admin/users:
 *   get:
 *     tags: [Admin]
 *     summary: User directory — searchable, filterable, newest first
 *     description: >-
 *       Each row carries the user's wallet balance alongside their profile, so the
 *       list is useful without opening each account. `search` matches any one of
 *       mobile, name, company name, email, PAN, GST or referral code
 *       (case-insensitive, partial).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *       - { in: query, name: search, schema: { type: string }, description: "Mobile, name, company, email, PAN, GST or referral code" }
 *       - { in: query, name: kycCompleted, schema: { type: boolean } }
 *       - { in: query, name: userType, schema: { type: string, enum: [vendor, individual] } }
 *       - { in: query, name: status, schema: { type: string, enum: [ACTIVE, BLOCKED] } }
 *     responses:
 *       200: { description: Users fetched successfully }
 *       401: { description: Admin authentication required }
 */
router.get('/users', adminAuth, adminController.listUsers);

/**
 * @openapi
 * /admin/users/{userId}:
 *   get:
 *     tags: [Admin]
 *     summary: Everything about one user — profile, KYC, wallet, referrals, activity totals and recent records
 *     description: >-
 *       The same payload the user sees at /user/me, plus a `recent` block holding
 *       their last 20 IMEI checks (with device model and IMEIs), last 20 wallet
 *       ledger movements and last 20 top-up orders. For the complete history use
 *       the paginated /admin/imei-checks and /admin/transactions endpoints.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string }, description: Mongo id of the user }
 *     responses:
 *       200:
 *         description: User details fetched successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     user: { type: object }
 *                     kyc: { type: object }
 *                     wallet: { type: object }
 *                     referral: { type: object }
 *                     activity: { type: object }
 *                     account: { type: object }
 *                     recent:
 *                       type: object
 *                       properties:
 *                         imeiChecks: { type: array, items: { type: object } }
 *                         transactions: { type: array, items: { type: object } }
 *                         payments: { type: array, items: { type: object } }
 *       401: { description: Admin authentication required }
 *       404: { description: User not found }
 *       422: { description: Malformed user id }
 */
router.get(
  '/users/:userId',
  adminAuth,
  userIdParamValidator,
  validateRequest,
  adminController.getUser
);

/**
 * @openapi
 * /admin/users/{userId}/reset-kyc:
 *   post:
 *     tags: [Admin]
 *     summary: Reset a user's KYC so they can redo the full onboarding flow
 *     description: >-
 *       Clears kycCompleted, aadhaarVerified, aadhaarNumberHash, PAN, email and
 *       userType. Use when a user is stuck — for example their Aadhaar is verified
 *       but the app's KYC button is unreachable in that state. Wallet balance,
 *       IMEI history and financial records are untouched.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string }, description: Mongo id of the user }
 *     responses:
 *       200: { description: KYC reset successfully }
 *       404: { description: User not found }
 *       409: { description: User has no KYC data to reset }
 *       422: { description: Malformed user id }
 */
router.post(
  '/users/:userId/reset-kyc',
  adminAuth,
  userIdParamValidator,
  validateRequest,
  adminController.resetUserKyc
);

/**
 * @openapi
 * /admin/notifications/send:
 *   post:
 *     tags: [Admin]
 *     summary: Send a push notification to a chosen audience
 *     description: >-
 *       Writes the notification to every recipient's in-app inbox and pushes it
 *       to their registered devices via FCM. The inbox write is the record — a
 *       device that is off, uninstalled or unregistered simply misses the push
 *       and sees the message on next open.
 *
 *
 *       Audience modes:
 *
 *       * `ALL` (default) — every active user.
 *
 *       * `USER_IDS` — an explicit list, e.g. one user after a support call.
 *
 *       * `FILTER` — by `userType`, `kycCompleted`, and/or `platform` (users with
 *         a registered device on that platform).
 *
 *
 *       Blocked and deleted accounts are excluded from every mode. Sends to 500
 *       users or fewer complete before this responds (`status: COMPLETED` with
 *       real counts); larger ones return `QUEUED` and continue in the background
 *       — poll `/admin/notifications/campaigns/{campaignId}` for progress.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, body]
 *             properties:
 *               title: { type: string, maxLength: 120, example: "Scheduled maintenance tonight" }
 *               body: { type: string, maxLength: 500, example: "IMEI checks will be unavailable from 1–2 AM IST." }
 *               type:
 *                 type: string
 *                 enum: [APP_UPDATE, PROMOTIONAL, TRANSACTIONAL, WALLET, KYC, IVS, SYSTEM]
 *                 default: PROMOTIONAL
 *               imageUrl: { type: string, example: "https://cdn.example.com/banner.png" }
 *               data:
 *                 type: object
 *                 description: Routing payload handed to the app verbatim.
 *                 example: { screen: "WalletScreen" }
 *               audience:
 *                 type: object
 *                 properties:
 *                   mode: { type: string, enum: [ALL, USER_IDS, FILTER], default: ALL }
 *                   userIds: { type: array, items: { type: string }, description: Required for mode USER_IDS }
 *                   filter:
 *                     type: object
 *                     properties:
 *                       userType: { type: string, enum: [vendor, individual] }
 *                       kycCompleted: { type: boolean }
 *                       platform: { type: string, enum: [android, ios, web] }
 *     responses:
 *       200:
 *         description: Notification sent (or queued for a large audience)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     campaign:
 *                       type: object
 *                       properties:
 *                         id: { type: string }
 *                         status: { type: string, enum: [QUEUED, SENDING, COMPLETED, FAILED] }
 *                         stats:
 *                           type: object
 *                           properties:
 *                             targeted: { type: integer, description: Users the audience resolved to }
 *                             delivered: { type: integer, description: Inbox rows written }
 *                             devices: { type: integer, description: Device tokens attempted }
 *                             pushSuccess: { type: integer }
 *                             pushFailed: { type: integer }
 *                     pushEnabled:
 *                       type: boolean
 *                       description: False when the server has no Firebase credentials — inbox only, no device push.
 *       401: { description: Admin authentication required }
 *       422: { description: Validation failed }
 */
router.post(
  '/notifications/send',
  adminAuth,
  sendNotificationValidator,
  validateRequest,
  adminController.sendNotification
);

/**
 * @openapi
 * /admin/notifications/campaigns:
 *   get:
 *     tags: [Admin]
 *     summary: Broadcast history with delivery stats
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: Notification campaigns fetched successfully }
 *       401: { description: Admin authentication required }
 */
router.get('/notifications/campaigns', adminAuth, adminController.listCampaigns);

/**
 * @openapi
 * /admin/notifications/campaigns/{campaignId}:
 *   get:
 *     tags: [Admin]
 *     summary: One broadcast, including live progress for a background send
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: campaignId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Notification campaign fetched successfully }
 *       404: { description: Notification campaign not found }
 */
router.get(
  '/notifications/campaigns/:campaignId',
  adminAuth,
  campaignIdParamValidator,
  validateRequest,
  adminController.getCampaign
);

/**
 * @openapi
 * /admin/app-versions:
 *   get:
 *     tags: [Admin]
 *     summary: Published release per platform
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: App versions fetched successfully }
 *       401: { description: Admin authentication required }
 */
router.get('/app-versions', adminAuth, adminController.listAppVersions);

/**
 * @openapi
 * /admin/app-versions/{platform}:
 *   put:
 *     tags: [Admin]
 *     summary: Publish or edit the release for a platform
 *     description: >-
 *       Drives GET /app/version, which every client calls at launch.
 *
 *
 *       * `latestVersion` — what the store is serving. Clients below it are
 *         offered an update.
 *
 *       * `minSupportedVersion` — the oldest build still allowed to run. Clients
 *         below it are FORCED to update. Leave empty to never force.
 *
 *       * `mandatory` — force everyone below `latestVersion`, not just below the
 *         minimum. The switch for the day a released build turns out to be
 *         harmful.
 *
 *
 *       A `minSupportedVersion` newer than `latestVersion` is refused: it would
 *       wall off every user with nothing to update to. Set `notify: true` to
 *       announce the release in the same call — only users on an older build are
 *       notified.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: platform, required: true, schema: { type: string, enum: [android, ios, web] } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [latestVersion]
 *             properties:
 *               latestVersion: { type: string, example: "1.4.2" }
 *               minSupportedVersion: { type: string, example: "1.4.0", nullable: true }
 *               mandatory: { type: boolean, default: false }
 *               releaseNotes: { type: string, example: "Faster IMEI checks and a fix for wallet receipts." }
 *               storeUrl: { type: string, example: "https://play.google.com/store/apps/details?id=in.grest.ivs" }
 *               notify: { type: boolean, default: false, description: Also push an update notice to users on an older build. }
 *     responses:
 *       200: { description: App version saved successfully }
 *       401: { description: Admin authentication required }
 *       422: { description: Validation failed, or minSupportedVersion is newer than latestVersion }
 */
router.put(
  '/app-versions/:platform',
  adminAuth,
  upsertAppVersionValidator,
  validateRequest,
  adminController.upsertAppVersion
);

/**
 * @openapi
 * /admin/app-versions/{platform}/notify:
 *   post:
 *     tags: [Admin]
 *     summary: Push "update available" to users on an older build
 *     description: >-
 *       Targets only users whose registered device on this platform reports a
 *       version older than the published release (a device that never reported
 *       one counts as old). Nobody already up to date is notified.
 *
 *
 *       The notification's `data` carries `latestVersion`, `storeUrl` and
 *       `forceUpdate`, so tapping it can open the store or raise the update wall
 *       with no further API call.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: platform, required: true, schema: { type: string, enum: [android, ios, web] } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title: { type: string, example: "Update available", description: Defaults to a standard update title. }
 *               body: { type: string, description: Defaults to a message built from the version and release notes. }
 *     responses:
 *       200: { description: Update notification sent to users on an older version }
 *       404: { description: No release has been published for this platform yet }
 */
router.post(
  '/app-versions/:platform/notify',
  adminAuth,
  notifyUpdateValidator,
  validateRequest,
  adminController.notifyAppUpdate
);

/* ------------------------------------------------------------------ *
 * Credit packs. See SUBSCRIPTION_DESIGN.md §8 — plans, quantities and
 * prices are data edited from here, never constants in the codebase.
 * ------------------------------------------------------------------ */

/**
 * @openapi
 * /admin/plans:
 *   get:
 *     tags: [Admin]
 *     summary: Every credit pack, active or not
 *     description: Each plan is returned with the same computed maths the app sees — effective per-check rate, discount and derived MRP — plus the custom tier's current rules.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Plans fetched successfully }
 *   post:
 *     tags: [Admin]
 *     summary: Create a credit pack
 *     description: >
 *       Rejected with 422 if the price would make this pack cheaper per check
 *       than the custom tier — that inverts the pricing ladder, making a small
 *       pack better value than buying in volume. A merely flat ladder succeeds
 *       and returns `warnings`.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code, name, tier, quotas, pricePaise]
 *             properties:
 *               code: { type: string, example: "PRO_MAX" }
 *               name: { type: string, example: "Pro Max" }
 *               tier: { type: string, enum: [BASIC, PRO, PRO_MAX, CUSTOM] }
 *               quotas: { type: object, example: { IVS_CHECK: 40, DIAGNOSE: 30 } }
 *               pricePaise: { type: integer, example: 169900 }
 *               mrpPaise: { type: integer, description: "Strikethrough anchor. Omit to derive it from the list unit prices." }
 *               badge: { type: string, example: "Most popular" }
 *               highlight: { type: boolean }
 *               sortOrder: { type: integer }
 *               audience: { type: string, enum: [individual, vendor, all] }
 *               isActive: { type: boolean }
 *     responses:
 *       201: { description: Plan created successfully }
 *       409: { description: A plan with this code already exists }
 *       422: { description: The price breaks the pricing ladder }
 */
router.get('/plans', adminAuth, adminController.listPlans);
router.post('/plans', adminAuth, createPlanValidator, validateRequest, adminController.createPlan);

/**
 * @openapi
 * /admin/plans/{planId}:
 *   patch:
 *     tags: [Admin]
 *     summary: Edit a credit pack (quantities, price, badge, ordering, active)
 *     description: >
 *       Any subset of fields. `code` is not editable — it is the identity seed
 *       scripts and reports address the plan by. Deactivate with
 *       `isActive: false` rather than deleting: purchases keep their own
 *       snapshot, but history views still need the plan to resolve.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: planId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Plan updated successfully }
 *       404: { description: Plan not found }
 *       422: { description: The price breaks the pricing ladder }
 */
router.patch(
  '/plans/:planId',
  adminAuth,
  planIdParamValidator,
  updatePlanValidator,
  validateRequest,
  adminController.updatePlan
);

/**
 * @openapi
 * /admin/entitlements/{userId}:
 *   get:
 *     tags: [Admin]
 *     summary: A customer's remaining credits, lifetime stats and recent movements
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Credits fetched successfully }
 *       404: { description: User not found }
 */
router.get(
  '/entitlements/:userId',
  adminAuth,
  userIdParamValidator,
  validateRequest,
  adminController.getUserEntitlement
);

/**
 * @openapi
 * /admin/entitlements/{userId}/adjust:
 *   post:
 *     tags: [Admin]
 *     summary: Grant or deduct credits manually
 *     description: >
 *       For refunds, goodwill and disputed checks. Never writes the counter
 *       directly — it goes through the same path as a purchase, writing an
 *       ADMIN_ADJUSTMENT ledger row stamped with the acting admin and the note.
 *       The note is required: there is no role separation on admin accounts, so
 *       this trail is the only control on an operator minting free credits.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [feature, delta, note]
 *             properties:
 *               feature: { type: string, example: "IVS_CHECK" }
 *               delta: { type: integer, example: 5, description: "Positive grants, negative deducts. Never zero." }
 *               note: { type: string, example: "Refund for failed check REF-123" }
 *     responses:
 *       200: { description: Credits adjusted successfully }
 *       402: { description: Deduction exceeds the customer's remaining credits }
 *       404: { description: User not found }
 */
router.post(
  '/entitlements/:userId/adjust',
  adminAuth,
  adjustCreditsValidator,
  validateRequest,
  adminController.adjustCredits
);

/**
 * @openapi
 * /admin/subscriptions:
 *   get:
 *     tags: [Admin]
 *     summary: Credit pack purchases, with captured revenue over the same filter
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [CREATED, PAID, FAILED, REFUNDED] }
 *       - in: query
 *         name: planCode
 *         schema: { type: string, example: "PRO_MAX" }
 *       - in: query
 *         name: userId
 *         schema: { type: string }
 *     responses:
 *       200: { description: Purchases fetched successfully }
 */
router.get('/subscriptions', adminAuth, adminController.listPlanPayments);

/* ------------------------------------------------------------------ *
 * Auctions. Read-only, except taking a listing down — an admin cannot
 * bid, reprice, or choose a winner. See AUCTION_DESIGN.md.
 * ------------------------------------------------------------------ */

/**
 * @openapi
 * /admin/auctions:
 *   get:
 *     tags: [Admin]
 *     summary: Every auction, including drafts customers never see
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, example: "LIVE,PAYMENT_PENDING" }
 *       - in: query
 *         name: sellerId
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Matches brand, model or IMEI.
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *     responses:
 *       200: { description: Auctions fetched successfully }
 */
router.get('/auctions', adminAuth, adminController.listAuctions);

/**
 * @openapi
 * /admin/auctions/reserved-buy-now:
 *   get:
 *     tags: [Admin]
 *     summary: Devices currently reserved by a Buy Now click
 *     description: >
 *       Every BUY_NOW_RESERVED listing with its buyer, the order the click
 *       created (shipping address), the open Razorpay checkout and any NEFT
 *       settlement recorded against it. A reservation held for a pending NEFT
 *       settlement has no paymentDueAt and heldForNeft true.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Reserved Buy Now devices }
 */
router.get('/auctions/reserved-buy-now', adminAuth, adminController.listReservedBuyNow);

/**
 * @openapi
 * /admin/auctions:
 *   post:
 *     tags: [Admin]
 *     summary: Create a Grest listing (draft)
 *     description: >
 *       Grest's own stock, listed from the portal. Owned by the Grest system
 *       account and marked sellerType PLATFORM, so publishing it is never
 *       charged a listing credit. Every buyer-facing rule still applies — photos
 *       required, duration bounds, blocked/stolen IMEI refused.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [device, condition, startPricePaise, bidIncrementPaise, startAt, endAt]
 *             properties:
 *               device: { type: object }
 *               condition: { type: string, enum: ["A+", "A", "super", "B+", "B", "B-", "C+", "C", "D+", "D", "fair", "E"] }
 *               conditionNotes: { type: string }
 *               photos: { type: array, items: { type: object } }
 *               startPricePaise: { type: integer, example: 1000000 }
 *               bidIncrementPaise: { type: integer, example: 50000 }
 *               buyNowPricePaise: { type: integer, example: 2000000, description: "Optional instant buy price. Must exceed startPricePaise." }
 *               startAt: { type: string, format: date-time }
 *               endAt: { type: string, format: date-time }
 *     responses:
 *       201: { description: Draft created successfully }
 *       422: { description: Validation failed }
 */
router.post(
  '/auctions',
  adminAuth,
  createListingValidator,
  validateRequest,
  adminController.createListing
);

/**
 * @openapi
 * /admin/auctions/lookup-imei:
 *   post:
 *     tags: [Admin]
 *     summary: Look a handset up in Blancco before listing it
 *     description: >
 *       Reads the diagnostic report Blancco's app already uploaded for this
 *       IMEI — it does not run a diagnosis. Returns the report, form prefill
 *       (make, model, colour), the grade, and `sellable: false` when the device
 *       is still locked to an iCloud account or an MDM profile.
 *       404 means the handset has never been through the diagnostics app.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [imei]
 *             properties:
 *               imei: { type: string, example: "356370162838962" }
 *     responses:
 *       200: { description: Device report fetched }
 *       404: { description: No report exists for this IMEI }
 *       502: { description: Blancco could not be reached }
 *       503: { description: Diagnostics not configured }
 */
router.post(
  '/auctions/lookup-imei',
  adminAuth,
  lookupImeiValidator,
  validateRequest,
  adminController.lookupDeviceImei
);

/**
 * @openapi
 * /admin/auctions/{auctionId}:
 *   patch:
 *     tags: [Admin]
 *     summary: Edit a draft listing
 *     description: >
 *       Drafts only. Once published the terms are frozen — people bid against a
 *       price and a deadline, and moving either afterwards is the most abusable
 *       thing a marketplace can allow.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Listing updated successfully }
 *       409: { description: Listing is already published }
 */
router.patch(
  '/auctions/:auctionId',
  adminAuth,
  updateListingValidator,
  validateRequest,
  adminController.updateListing
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/publish:
 *   post:
 *     tags: [Admin]
 *     summary: Publish a Grest listing (no credit charged)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Listing published }
 *       409: { description: Not a draft }
 *       422: { description: No photos, blocked IMEI, or duration out of bounds }
 */
/**
 * @openapi
 * /admin/auctions/{auctionId}/photos:
 *   post:
 *     tags: [Admin]
 *     summary: Upload device photos onto a Grest draft
 *     description: >
 *       Multipart, field name `photos`, up to 20 files per request and at most
 *       `auctionMaxPhotos` on the listing. JPG, PNG or WEBP, each under the
 *       configured size limit. The portal posts the files and this server puts
 *       them in S3 — the browser never needs AWS credentials.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               photos:
 *                 type: array
 *                 items: { type: string, format: binary }
 *     responses:
 *       201: { description: Photos uploaded; returns the listing with photo ids and urls }
 *       400: { description: Too many photos, wrong type, or file too large }
 *       409: { description: Listing is already published }
 */
router.post(
  '/auctions/:auctionId/photos',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  uploadAuctionPhotos,
  adminController.addListingPhotos
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/photos/presigned-url:
 *   post:
 *     tags: [Admin]
 *     summary: Generate a presigned URL for direct S3 upload
 *     description: >
 *       Returns a presigned URL valid for 15 minutes that the browser can use
 *       to upload directly to S3 without server involvement. After uploading,
 *       call /photos/confirm with the S3 key to register the photo.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [filename, contentType]
 *             properties:
 *               filename: { type: string, example: "device.jpg" }
 *               contentType: { type: string, enum: ["image/jpeg", "image/png", "image/webp"], example: "image/jpeg" }
 *     responses:
 *       200: { description: Presigned URL generated }
 *       400: { description: Invalid content type }
 *       404: { description: Listing not found }
 *       409: { description: Listing is already published or too many photos }
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               success: { type: boolean, example: true }
 *               data:
 *                 type: object
 *                 properties:
 *                   url: { type: string, example: "https://grest-ecomm-test.s3.ap-south-1.amazonaws.com/auctions/..." }
 *                   key: { type: string, example: "auctions/6ac09d6028faf8a1ca4e7092/1699564234-abc123.jpg" }
 *                   expiresIn: { type: integer, example: 900, description: "Seconds until URL expires" }
 */
router.post(
  '/auctions/:auctionId/photos/presigned-url',
  adminAuth,
  presignedUrlValidator,
  validateRequest,
  adminController.getPresignedUrl
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/photos/confirm:
 *   post:
 *     tags: [Admin]
 *     summary: Confirm an S3 direct upload and add photo to listing
 *     description: >
 *       After uploading directly to S3, call this endpoint with the S3 metadata
 *       to register the photo on the listing. The browser uploads directly to S3
 *       and this server just records it in the database.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [s3Key, filename, contentType, size]
 *             properties:
 *               s3Key: { type: string, example: "auctions/6ac09d6028faf8a1ca4e7092/1699564234-abc123.jpg" }
 *               filename: { type: string, example: "photo.jpg" }
 *               contentType: { type: string, example: "image/jpeg" }
 *               size: { type: integer, example: 2048576 }
 *     responses:
 *       201: { description: Photo confirmed and added to listing }
 *       400: { description: Invalid S3 key or file too large }
 *       404: { description: Listing not found }
 *       409: { description: Listing is already published or too many photos }
 */
router.post(
  '/auctions/:auctionId/photos/confirm',
  adminAuth,
  confirmS3PhotoValidator,
  validateRequest,
  adminController.confirmS3Photo
);

/**
 * @openapi
 * /admin/auctions/{auctionId}:
 *   delete:
 *     tags: [Admin]
 *     summary: Delete a listing that is not sold and not in play
 *     description: >
 *       Allowed for DRAFT, SCHEDULED, ENDED_NO_BIDS, PAYMENT_EXPIRED and
 *       CANCELLED. Refused (409) for SOLD, LIVE, BUY_NOW_RESERVED and
 *       PAYMENT_PENDING, and for any listing with a PAID payment or a paid
 *       order. Deletes the listing, its bids, its unpaid orders and its stored
 *       photo objects; payment records are kept. With ?live=true a LIVE
 *       auction can be deleted too ("Delete bid" on the edit page); its
 *       bidders are notified.
 *     parameters:
 *       - in: query
 *         name: live
 *         schema: { type: boolean }
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Listing deleted }
 *       404: { description: Listing not found (or already deleted) }
 *       409: { description: Sold, in play, or has a completed payment }
 */
router.delete(
  '/auctions/:auctionId',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.deleteListing
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/photos/{photoId}:
 *   delete:
 *     tags: [Admin]
 *     summary: Remove one photo from a draft
 *     description: Deletes the stored object too, so removing a photo does not orphan a file in S3.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Photo removed }
 *       404: { description: Photo not found on this listing }
 */
router.delete(
  '/auctions/:auctionId/photos/:photoId',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.removeListingPhoto
);

router.post(
  '/auctions/:auctionId/publish',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.publishListing
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/relist:
 *   post:
 *     tags: [Admin]
 *     summary: Put an unsold or unpaid device back up as a fresh draft
 *     description: >
 *       Clones the listing rather than reopening it — the finished auction keeps
 *       its own bids and defaulters as a record of what happened. The new draft
 *       starts clean, so a bidder who failed to pay last time may bid again.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Relisted as a new draft }
 *       409: { description: That auction cannot be relisted }
 */
router.post(
  '/auctions/:auctionId/relist',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.relistAuction
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/rebid:
 *   post:
 *     tags: [Admin]
 *     summary: Re-bid — archive this round's bidders and move the listing back to draft
 *     description: >-
 *       For an unsold auction (ENDED_NO_BIDS, PAYMENT_EXPIRED or CANCELLED):
 *       snapshots the current round's bids into the auction's bidRounds history,
 *       deletes the live bids, and sends the SAME listing back to DRAFT so it can
 *       be edited and re-published for a fresh round. Refuses if any order or
 *       payment is attached. Previous bidders are preserved, not discarded.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: auctionId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Moved to draft; previous round archived }
 *       404: { description: Auction not found }
 *       409: { description: Not re-biddable from its current state, or money is attached }
 */
router.post(
  '/auctions/:auctionId/rebid',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.rebidAuction
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/reopen-payment:
 *   post:
 *     tags: [Admin]
 *     summary: Extend the payment window for the current winner
 *     description: >-
 *       Resets paymentDueAt to now + the configured payment window. Use when the
 *       winning bidder ran into a payment issue and needs extra time. The auction
 *       must be PAYMENT_PENDING with an active winner. The winner is notified.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: auctionId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Payment window extended }
 *       404: { description: Auction not found }
 *       409: { description: No winner currently waiting to pay }
 */
router.post(
  '/auctions/:auctionId/reopen-payment',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.reopenAuctionPayment
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/pass-bid:
 *   post:
 *     tags: [Admin]
 *     summary: Pass the device to the next bidder, or restore an expired bidder's window
 *     description: >-
 *       State-driven. PAYMENT_PENDING → the current winner forfeits now and the
 *       device is offered to the next bidder down (or ends PAYMENT_EXPIRED if
 *       none). PAYMENT_EXPIRED → the lapsed top bidder gets their payment window
 *       back. Everyone affected is notified.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: auctionId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Bid passed on or window restored }
 *       404: { description: Auction not found }
 *       409: { description: Auction cannot be passed on from its current state }
 */
router.post(
  '/auctions/:auctionId/pass-bid',
  adminAuth,
  passBidValidator,
  validateRequest,
  adminController.passAuctionBid
);

/* ---- Orders: the fulfilment queue -------------------------------- */

/**
 * @openapi
 * /admin/orders:
 *   get:
 *     tags: [Admin]
 *     summary: Device orders — buyer, address, payment and delivery status
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [PENDING, DISPATCHED, DELIVERED, CANCELLED] }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Matches recipient name, phone or pincode.
 *     responses:
 *       200: { description: Orders fetched successfully }
 */
router.get('/orders', adminAuth, adminController.listOrders);

/**
 * @openapi
 * /admin/orders/settlement:
 *   get:
 *     tags: [Admin]
 *     summary: What Grest owes each vendor for sold devices
 *     description: >
 *       There is no automated payout — Grest collects the buyer's money and
 *       settles with vendors out of band. This is the view that says how much,
 *       to whom. Platform listings are excluded; Grest does not owe itself.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Settlement fetched successfully }
 */
router.get('/orders/settlement', adminAuth, adminController.vendorSettlement);

/**
 * @openapi
 * /admin/orders/{orderId}:
 *   patch:
 *     tags: [Admin]
 *     summary: Move an order along, or add a note
 *     description: >
 *       PENDING → DISPATCHED → DELIVERED, or CANCELLED from either of the first
 *       two. DELIVERED is terminal. The buyer is notified on every status change.
 *       Send a note alone to record something without moving the order.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status: { type: string, enum: [PENDING, DISPATCHED, DELIVERED, CANCELLED] }
 *               note: { type: string, example: "Handed to Bluedart, AWB 12345" }
 *     responses:
 *       200: { description: Order updated successfully }
 *       409: { description: That status transition is not allowed }
 */
router.patch(
  '/orders/:orderId',
  adminAuth,
  updateOrderValidator,
  validateRequest,
  adminController.updateOrder
);

/**
 * @openapi
 * /admin/auctions/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Auction dashboard counters
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Stats fetched successfully }
 */
router.get('/auctions/stats', adminAuth, adminController.getAuctionStats);

/**
 * @openapi
 * /admin/auctions/{auctionId}:
 *   get:
 *     tags: [Admin]
 *     summary: One auction with its seller, winner and recent bids
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: auctionId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Auction fetched successfully }
 *       404: { description: Auction not found }
 */
router.get(
  '/auctions/:auctionId',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.getAuctionDetail
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/bids:
 *   get:
 *     tags: [Admin]
 *     summary: Full bid history with bidders identified
 *     description: Unlike the customer-facing history, which shows first names only, this identifies every bidder — it is the view for investigating shill bidding.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Bid history fetched successfully }
 */
router.get(
  '/auctions/:auctionId/bids',
  adminAuth,
  adminAuctionIdParamValidator,
  validateRequest,
  adminController.getAuctionBids
);

/**
 * @openapi
 * /admin/auctions/{auctionId}/takedown:
 *   post:
 *     tags: [Admin]
 *     summary: Remove a listing, even one with live bids
 *     description: >
 *       For a stolen handset, a fraudulent listing or an abusive description.
 *       Unlike the seller's own cancel this works mid-auction, which is the
 *       point — but everyone who bid is notified, and the reason is recorded.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, example: "IMEI reported stolen by CEIR" }
 *     responses:
 *       200: { description: Auction removed successfully }
 *       409: { description: Auction is already closed }
 *       422: { description: A reason is required }
 */
router.post(
  '/auctions/:auctionId/takedown',
  adminAuth,
  takeDownAuctionValidator,
  validateRequest,
  adminController.takeDownAuction
);

/* ------------------------------------------------------------------ *
 * Bidding KYC review — individuals who want to bid submit a shop/GST  *
 * form; admin approves or rejects. Approved users get biddingKycStatus *
 * 'approved' and can then place bids.                                  *
 * ------------------------------------------------------------------ */

/**
 * @openapi
 * /admin/bidding-kyc:
 *   get:
 *     tags: [Admin]
 *     summary: List bidding KYC applications from individual users
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *       - { in: query, name: status, schema: { type: string, enum: [pending, approved, rejected] } }
 *     responses:
 *       200: { description: Applications fetched successfully }
 */
router.get('/bidding-kyc', adminAuth, adminController.listBiddingKyc);

/**
 * @openapi
 * /admin/bidding-kyc/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: Get one bidding KYC application with all document photos
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Application fetched successfully }
 *       404: { description: Application not found }
 */
router.get(
  '/bidding-kyc/:id',
  adminAuth,
  biddingKycIdParamValidator,
  validateRequest,
  adminController.getBiddingKyc
);

/**
 * @openapi
 * /admin/bidding-kyc/{id}/approve:
 *   post:
 *     tags: [Admin]
 *     summary: Approve a pending bidding KYC application
 *     description: The user's biddingKycStatus is set to 'approved' and they can immediately bid.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Application approved }
 *       409: { description: Application is not in pending state }
 *       404: { description: Application not found }
 */
router.post(
  '/bidding-kyc/:id/approve',
  adminAuth,
  biddingKycIdParamValidator,
  validateRequest,
  adminController.approveBiddingKyc
);

/**
 * @openapi
 * /admin/bidding-kyc/{id}/reject:
 *   post:
 *     tags: [Admin]
 *     summary: Reject a pending bidding KYC application
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, example: "GST number does not match the uploaded certificate." }
 *     responses:
 *       200: { description: Application rejected }
 *       409: { description: Application is not in pending state }
 *       404: { description: Application not found }
 */
router.post(
  '/bidding-kyc/:id/reject',
  adminAuth,
  biddingKycIdParamValidator,
  rejectBiddingKycValidator,
  validateRequest,
  adminController.rejectBiddingKyc
);

/* ------------------------------------------------------------------ *
 * NEFT / off-platform settlement (maker-checker)
 *
 * When a buyer pays by NEFT/IMPS/bank transfer instead of through the app,
 * one admin records it and a *different* admin approves it. Approval runs the
 * same write the sale would have: a PAID Payment, an Order, and the auction
 * marked SOLD. Settled rows appear on /admin/payments as BANK_IMPS.
 * ------------------------------------------------------------------ */

/**
 * @openapi
 * /admin/neft-settlements:
 *   post:
 *     tags: [Admin]
 *     summary: Record an off-platform (NEFT/IMPS) payment against an auction (maker step)
 *     description: >-
 *       Creates a PENDING settlement. A different admin must approve it before
 *       the auction is marked SOLD. For AUCTION_WIN the buyer and amount come
 *       from the auction's winner; for BUY_NOW pass the buyer's mobile.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [auctionId, kind, bankRef]
 *             properties:
 *               auctionId: { type: string }
 *               kind: { type: string, enum: [AUCTION_WIN, BUY_NOW] }
 *               bankRef: { type: string, example: "HDFC74B363E28243" }
 *               method: { type: string, enum: [NEFT, IMPS, MANUAL] }
 *               buyerMobile: { type: string, description: "Required when kind is BUY_NOW" }
 *     responses:
 *       201: { description: Settlement recorded, pending approval }
 *       409: { description: Auction already has an order / live settlement, or is not settleable }
 *       404: { description: Auction or buyer not found }
 */
router.post(
  '/neft-settlements',
  adminAuth,
  recordNeftValidator,
  validateRequest,
  adminController.recordNeftSettlement
);

/**
 * @openapi
 * /admin/neft-settlements:
 *   get:
 *     tags: [Admin]
 *     summary: List NEFT settlements (the approval queue)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *       - { in: query, name: status, schema: { type: string, enum: [PENDING, APPROVED, REJECTED] } }
 *     responses:
 *       200: { description: Settlements fetched }
 */
router.get('/neft-settlements', adminAuth, adminController.listNeftSettlements);

/**
 * @openapi
 * /admin/neft-settlements/{id}/approve:
 *   post:
 *     tags: [Admin]
 *     summary: Approve a pending NEFT settlement (checker step — must be a different admin)
 *     description: Marks the auction SOLD with a PAID Payment and an Order. Idempotent and guarded.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Settlement approved, sale completed }
 *       409: { description: Not pending, recorded by the same admin, or no longer settleable }
 *       404: { description: Settlement not found }
 */
router.post(
  '/neft-settlements/:id/approve',
  adminAuth,
  neftIdParamValidator,
  validateRequest,
  adminController.approveNeftSettlement
);

/**
 * @openapi
 * /admin/neft-settlements/{id}/reject:
 *   post:
 *     tags: [Admin]
 *     summary: Reject a pending NEFT settlement (checker step — must be a different admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, example: "Bank reference could not be verified." }
 *     responses:
 *       200: { description: Settlement rejected }
 *       409: { description: Not pending, or recorded by the same admin }
 *       404: { description: Settlement not found }
 */
router.post(
  '/neft-settlements/:id/reject',
  adminAuth,
  neftIdParamValidator,
  rejectNeftValidator,
  validateRequest,
  adminController.rejectNeftSettlement
);

/* ------------------------------------------------------------------ *
 * Vendor licence management
 * ------------------------------------------------------------------ */

/**
 * @openapi
 * /admin/vendors:
 *   get:
 *     tags: [Admin]
 *     summary: List all vendors
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *     responses:
 *       200: { description: Vendors fetched successfully }
 *   post:
 *     tags: [Admin]
 *     summary: Create a vendor and generate their API key
 *     description: >
 *       Returns the vendor record and a one-time plain-text API key. The key is
 *       never stored in plain text — it cannot be recovered after this response.
 *       The vendor must include it as X-Api-Key on every /wrapper/check-imei call.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email]
 *             properties:
 *               name: { type: string, example: "Acme Corp" }
 *               email: { type: string, example: "api@acmecorp.com" }
 *     responses:
 *       201: { description: Vendor created — apiKey returned once }
 *       422: { description: Validation failed or email already registered }
 */
router.get('/vendors', adminAuth, adminController.listVendors);
router.post('/vendors', adminAuth, createVendorValidator, validateRequest, adminController.createVendor);

/**
 * @openapi
 * /admin/vendors/{vendorId}:
 *   get:
 *     tags: [Admin]
 *     summary: Get a vendor by id
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: vendorId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Vendor fetched successfully }
 *       404: { description: Vendor not found }
 *   patch:
 *     tags: [Admin]
 *     summary: Update vendor name, email, or active status
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: vendorId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               email: { type: string }
 *               isActive: { type: boolean }
 *     responses:
 *       200: { description: Vendor updated }
 *       404: { description: Vendor not found }
 */
router.get(
  '/vendors/:vendorId',
  adminAuth,
  vendorIdParamValidator,
  validateRequest,
  adminController.getVendor
);
router.patch(
  '/vendors/:vendorId',
  adminAuth,
  updateVendorValidator,
  validateRequest,
  adminController.updateVendor
);

/**
 * @openapi
 * /admin/vendors/{vendorId}/grant:
 *   post:
 *     tags: [Admin]
 *     summary: Grant licences to a vendor
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: vendorId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount, note]
 *             properties:
 *               amount: { type: integer, minimum: 1, example: 100 }
 *               note: { type: string, example: "Initial pack — purchase order #PO-2026-001" }
 *     responses:
 *       200: { description: Licences granted, vendor.licences reflects the new balance }
 *       404: { description: Vendor not found }
 */
router.post(
  '/vendors/:vendorId/grant',
  adminAuth,
  grantLicencesValidator,
  validateRequest,
  adminController.grantVendorLicences
);

/**
 * @openapi
 * /admin/vendors/{vendorId}/ledger:
 *   get:
 *     tags: [Admin]
 *     summary: Licence transaction history for a vendor
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: vendorId, required: true, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *     responses:
 *       200: { description: Licence history fetched }
 *       404: { description: Vendor not found }
 */
router.get(
  '/vendors/:vendorId/ledger',
  adminAuth,
  vendorIdParamValidator,
  validateRequest,
  adminController.getVendorLedger
);

module.exports = router;
