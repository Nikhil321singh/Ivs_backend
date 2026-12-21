const { body, param } = require('express-validator');
const { SETTING_DEFINITIONS } = require('../../constants/settings');
const {
  NOTIFICATION_TYPE,
  AUDIENCE_MODE,
  DEVICE_PLATFORM,
} = require('../../constants/notification');
const USER_TYPE = require('../../constants/userType');
const { PLAN_TIER, PLAN_AUDIENCE } = require('../../constants/entitlementEnums');
const { DEVICE_CONDITION, FULFILMENT_STATUS } = require('../../constants/auctionEnums');

const loginValidator = [
  body('email')
    .trim()
    .notEmpty()
    .withMessage('Email is required.')
    .isEmail()
    .withMessage('Please provide a valid email address.')
    .normalizeEmail(),
  body('password').notEmpty().withMessage('Password is required.'),
];

// The body is a partial settings patch: every key must be a known setting and
// carry the declared type. Unknown keys are rejected outright rather than
// silently dropped, so a typo in the portal surfaces instead of doing nothing.
const updateSettingsValidator = [
  body().custom((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Request body must be an object of settings.');
    }

    const keys = Object.keys(value);

    if (keys.length === 0) {
      throw new Error('At least one setting must be provided.');
    }

    keys.forEach((key) => {
      const definition = SETTING_DEFINITIONS[key];

      if (!definition) {
        throw new Error(`Unknown setting: ${key}`);
      }

      if (definition.type === 'boolean' && typeof value[key] !== 'boolean') {
        throw new Error(`Setting ${key} must be true or false.`);
      }

      if (definition.type === 'integer') {
        const parsed = Number(value[key]);

        if (!Number.isInteger(parsed)) {
          throw new Error(`Setting ${key} must be a whole number.`);
        }
        // Reject out-of-range here rather than letting the service clamp it, so
        // the operator is told their price was refused instead of silently
        // saving a different one.
        if (definition.min !== undefined && parsed < definition.min) {
          throw new Error(`Setting ${key} must be at least ${definition.min}.`);
        }
        if (definition.max !== undefined && parsed > definition.max) {
          throw new Error(`Setting ${key} must be at most ${definition.max}.`);
        }
      }
    });

    return true;
  }),
];

// Rejects a malformed id up front with a 422 carrying a field name, rather
// than letting Mongoose raise a CastError that surfaces as a bare 400.
const userIdParamValidator = [
  param('userId').isMongoId().withMessage('A valid user id is required.'),
];

/**
 * A broadcast from the console.
 *
 * The audience modes an admin may pick here are ALL, USER_IDS and FILTER.
 * OUTDATED_APP is deliberately absent: it needs a published release to compare
 * against, so it is only reachable through the app-update endpoint, which has
 * that release in hand.
 */
const BROADCAST_AUDIENCE_MODES = [
  AUDIENCE_MODE.ALL,
  AUDIENCE_MODE.USER_IDS,
  AUDIENCE_MODE.FILTER,
];

const MONGO_ID = /^[0-9a-fA-F]{24}$/;

const sendNotificationValidator = [
  body('title')
    .trim()
    .notEmpty()
    .withMessage('Title is required.')
    .bail()
    // Android truncates a notification title around 65 characters and iOS
    // around 40. 120 leaves room for the inbox copy while still refusing an
    // entire paragraph pasted into the wrong field.
    .isLength({ max: 120 })
    .withMessage('Title must be 120 characters or fewer.'),
  body('body')
    .trim()
    .notEmpty()
    .withMessage('Message body is required.')
    .bail()
    .isLength({ max: 500 })
    .withMessage('Message body must be 500 characters or fewer.'),
  body('type')
    .optional({ values: 'falsy' })
    .isIn(Object.values(NOTIFICATION_TYPE))
    .withMessage(`Type must be one of: ${Object.values(NOTIFICATION_TYPE).join(', ')}.`),
  body('imageUrl')
    .optional({ values: 'falsy' })
    .trim()
    .isURL({ require_protocol: true })
    .withMessage('imageUrl must be a full URL including https://'),
  body('data')
    .optional()
    .custom((value) => {
      if (typeof value !== 'object' || Array.isArray(value) || value === null) {
        throw new Error('data must be an object of key/value pairs.');
      }
      return true;
    }),
  body('audience')
    .optional()
    .custom((audience) => {
      if (typeof audience !== 'object' || Array.isArray(audience) || audience === null) {
        throw new Error('audience must be an object.');
      }

      const mode = audience.mode || AUDIENCE_MODE.ALL;

      if (!BROADCAST_AUDIENCE_MODES.includes(mode)) {
        throw new Error(`audience.mode must be one of: ${BROADCAST_AUDIENCE_MODES.join(', ')}.`);
      }

      if (mode === AUDIENCE_MODE.USER_IDS) {
        const ids = audience.userIds;
        if (!Array.isArray(ids) || ids.length === 0) {
          throw new Error('audience.userIds must be a non-empty array for mode USER_IDS.');
        }
        // Caught here rather than by Mongo, so one mistyped id reports itself
        // instead of failing the whole send with a CastError.
        if (!ids.every((id) => MONGO_ID.test(String(id)))) {
          throw new Error('audience.userIds must all be valid user ids.');
        }
      }

      if (mode === AUDIENCE_MODE.FILTER) {
        const filter = audience.filter || {};
        if (filter.userType && !Object.values(USER_TYPE).includes(filter.userType)) {
          throw new Error(`audience.filter.userType must be one of: ${Object.values(USER_TYPE).join(', ')}.`);
        }
        if (filter.platform && !Object.values(DEVICE_PLATFORM).includes(filter.platform)) {
          throw new Error(`audience.filter.platform must be one of: ${Object.values(DEVICE_PLATFORM).join(', ')}.`);
        }
        if (
          filter.kycCompleted !== undefined &&
          typeof filter.kycCompleted !== 'boolean' &&
          !['true', 'false'].includes(String(filter.kycCompleted))
        ) {
          throw new Error('audience.filter.kycCompleted must be true or false.');
        }
      }

      return true;
    }),
];

const campaignIdParamValidator = [
  param('campaignId').isMongoId().withMessage('A valid campaign id is required.'),
];

const planIdParamValidator = [
  param('planId').isMongoId().withMessage('A valid plan id is required.'),
];

const createPlanValidator = [
  body('code').trim().notEmpty().withMessage('code is required.'),
  body('name').trim().notEmpty().withMessage('name is required.'),
  body('tier')
    .isIn(Object.values(PLAN_TIER))
    .withMessage(`tier must be one of: ${Object.values(PLAN_TIER).join(', ')}.`),
  body('quotas').isObject().withMessage('quotas must be an object, e.g. { "IVS_CHECK": 20 }.'),
  body('quotas.*').isInt({ min: 0 }).withMessage('Each quota must be a whole number.').toInt(),
  body('pricePaise')
    .isInt({ min: 0 })
    .withMessage('pricePaise must be a whole number of paise.')
    .toInt(),
  body('mrpPaise').optional({ nullable: true }).isInt({ min: 0 }).toInt(),
  body('badge').optional({ nullable: true }).isString().trim(),
  body('highlight').optional().isBoolean().toBoolean(),
  body('sortOrder').optional().isInt().toInt(),
  body('audience').optional().isIn(Object.values(PLAN_AUDIENCE)),
  body('validityDays').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('isActive').optional().isBoolean().toBoolean(),
];

// Same rules, all optional — a PATCH may carry any subset. `code` is not
// editable: it is the identity seed scripts and reports address a plan by.
const updatePlanValidator = [
  body('name').optional().trim().notEmpty(),
  body('tier').optional().isIn(Object.values(PLAN_TIER)),
  body('quotas').optional().isObject(),
  body('quotas.*').optional().isInt({ min: 0 }).toInt(),
  body('pricePaise').optional().isInt({ min: 0 }).toInt(),
  body('mrpPaise').optional({ nullable: true }).isInt({ min: 0 }).toInt(),
  body('badge').optional({ nullable: true }).isString().trim(),
  body('highlight').optional().isBoolean().toBoolean(),
  body('sortOrder').optional().isInt().toInt(),
  body('audience').optional().isIn(Object.values(PLAN_AUDIENCE)),
  body('validityDays').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('isActive').optional().isBoolean().toBoolean(),
];

/**
 * `note` is required, not optional politeness. Admin has no role separation, so
 * the note plus the recorded adminId is the entire audit story for why a
 * customer's credits changed.
 */
const adjustCreditsValidator = [
  param('userId').isMongoId().withMessage('A valid user id is required.'),
  body('feature').trim().notEmpty().withMessage('feature is required.'),
  body('delta')
    .isInt()
    .withMessage('delta must be a whole number — positive to grant, negative to deduct.')
    .toInt()
    .custom((value) => {
      if (value === 0) throw new Error('delta cannot be zero.');
      return true;
    }),
  body('note')
    .trim()
    .notEmpty()
    .withMessage('A note is required so the adjustment is explainable later.')
    .isLength({ max: 500 })
    .withMessage('note must be 500 characters or fewer.'),
];

const adminAuctionIdParamValidator = [
  param('auctionId').isMongoId().withMessage('A valid auction id is required.'),
];

/**
 * `reason` is required. Taking a seller's listing down — possibly mid-auction,
 * with bidders committed — is not something an operator should be able to do
 * without leaving a record of why.
 */
const takeDownAuctionValidator = [
  ...adminAuctionIdParamValidator,
  body('reason')
    .trim()
    .notEmpty()
    .withMessage('A reason is required to take a listing down.')
    .isLength({ max: 500 })
    .withMessage('reason must be 500 characters or fewer.'),
];

/**
 * A Grest listing, created from the portal. Mirrors the customer-side rules —
 * money in paise, times as ISO strings, condition from the shared enum — so a
 * platform listing and a vendor listing are the same shape of thing.
 */
// The listing IMEI field takes any identifier — digits or letters, any length —
// so devices without a standard 15-digit IMEI (serial-only stock, etc.) can be
// looked up and listed. Only an empty value is refused. Numbers are coerced to
// strings so a JSON number and a typed string behave the same.
const asIdentifier = (value) => (value === null || value === undefined ? value : String(value));

const lookupImeiValidator = [
  body('imei')
    .customSanitizer(asIdentifier)
    .isString()
    .withMessage('An IMEI or device identifier is required.')
    .trim()
    .notEmpty()
    .withMessage('An IMEI or device identifier is required.'),
];

const createListingValidator = [
  body('device').isObject().withMessage('device is required.'),
  body('device.brand').trim().notEmpty().withMessage('Device brand is required.').isLength({ max: 60 }),
  body('device.model').trim().notEmpty().withMessage('Device model is required.').isLength({ max: 120 }),
  body('device.storageGb').optional({ nullable: true }).isInt({ min: 0, max: 4096 }).toInt(),
  body('device.ramGb').optional({ nullable: true }).isInt({ min: 0, max: 1024 }).toInt(),
  body('device.color').optional({ nullable: true }).trim().isLength({ max: 40 }),
  body('device.imei')
    .optional({ nullable: true })
    .customSanitizer(asIdentifier)
    .isString()
    .withMessage('IMEI must be text or a number.')
    .trim(),
  body('condition')
    .isIn(Object.values(DEVICE_CONDITION))
    .withMessage(`condition must be one of: ${Object.values(DEVICE_CONDITION).join(', ')}.`),
  body('conditionNotes').optional({ nullable: true }).trim().isLength({ max: 2000 }),
  body('manualBatteryHealthPercent')
    .optional({ nullable: true })
    .isInt({ min: 1, max: 100 })
    .withMessage('Enter a number from 1 to 100.')
    .toInt(),
  body('photos').optional().isArray(),
  body('photos.*.url').optional().isString().trim().notEmpty(),
  body('photos.*.publicId').optional().isString().trim().notEmpty(),
  body('startPricePaise').isInt({ min: 0 }).withMessage('startPricePaise must be whole paise.').toInt(),
  body('bidIncrementPaise').isInt({ min: 1 }).withMessage('bidIncrementPaise must be at least 1.').toInt(),
  // The instant buy price. Optional — a listing without one can only be won by
  // bidding. Checked against the start price so it can never be the cheaper of
  // the two, which would make bidding pointless.
  body('buyNowPricePaise')
    .optional({ nullable: true })
    .isInt({ min: 1 })
    .toInt()
    .custom((value, { req }) => {
      if (value !== null && value !== undefined && value <= req.body.startPricePaise) {
        throw new Error('buyNowPricePaise must be higher than startPricePaise.');
      }
      return true;
    }),
  body('startAt').isISO8601().withMessage('startAt must be an ISO 8601 date.').toDate(),
  body('endAt').isISO8601().withMessage('endAt must be an ISO 8601 date.').toDate(),
];

// Same rules, all optional — a PATCH may carry any subset of a draft.
const updateListingValidator = [
  ...adminAuctionIdParamValidator,
  body('device').optional().isObject(),
  body('device.brand').optional().trim().notEmpty().isLength({ max: 60 }),
  body('device.model').optional().trim().notEmpty().isLength({ max: 120 }),
  body('condition').optional().isIn(Object.values(DEVICE_CONDITION)),
  body('conditionNotes').optional({ nullable: true }).trim().isLength({ max: 2000 }),
  body('manualBatteryHealthPercent')
    .optional({ nullable: true })
    .isInt({ min: 1, max: 100 })
    .withMessage('Enter a number from 1 to 100.')
    .toInt(),
  body('photos').optional().isArray(),
  body('startPricePaise').optional().isInt({ min: 0 }).toInt(),
  body('bidIncrementPaise').optional().isInt({ min: 1 }).toInt(),
  body('buyNowPricePaise').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('startAt').optional().isISO8601().toDate(),
  body('endAt').optional().isISO8601().toDate(),
];

const orderIdParamValidator = [
  param('orderId').isMongoId().withMessage('A valid order id is required.'),
];

const updateOrderValidator = [
  ...orderIdParamValidator,
  body('status')
    .optional()
    .isIn(Object.values(FULFILMENT_STATUS))
    .withMessage(`status must be one of: ${Object.values(FULFILMENT_STATUS).join(', ')}.`),
  body('note').optional({ nullable: true }).trim().isLength({ max: 1000 }),
  body().custom((_v, { req }) => {
    if (!req.body.status && !req.body.note) {
      throw new Error('Provide a status, a note, or both.');
    }
    return true;
  }),
];

const presignedUrlValidator = [
  ...adminAuctionIdParamValidator,
  body('filename')
    .trim()
    .notEmpty()
    .withMessage('Filename is required.')
    .isLength({ max: 255 })
    .withMessage('Filename is too long.'),
  body('contentType')
    .trim()
    .notEmpty()
    .withMessage('Content type is required.')
    .isIn(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])
    .withMessage('Only JPG, PNG, and WEBP images are allowed.'),
];

const confirmS3PhotoValidator = [
  ...adminAuctionIdParamValidator,
  body('s3Key')
    .trim()
    .notEmpty()
    .withMessage('S3 key is required.')
    .matches(/^auctions\/[a-f0-9]{24}\/[a-z0-9\-._]+$/)
    .withMessage('Invalid S3 key format.'),
  body('filename')
    .trim()
    .notEmpty()
    .withMessage('Filename is required.')
    .isLength({ max: 255 })
    .withMessage('Filename is too long.'),
  body('contentType')
    .trim()
    .notEmpty()
    .withMessage('Content type is required.')
    .isIn(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])
    .withMessage('Only JPG, PNG, and WEBP images are allowed.'),
  body('size')
    .isInt({ min: 1 })
    .withMessage('Size must be a positive integer.')
    .custom((value, { req }) => {
      const maxSizeMb = 5; // Should match env.upload.maxSizeMb
      const maxSizeBytes = maxSizeMb * 1024 * 1024;
      if (value > maxSizeBytes) {
        throw new Error(`File size must be smaller than ${maxSizeMb}MB.`);
      }
      return true;
    }),
];

const biddingKycIdParamValidator = [
  param('id').isMongoId().withMessage('A valid application id is required.'),
];

const rejectBiddingKycValidator = [
  ...biddingKycIdParamValidator,
  body('reason')
    .trim()
    .notEmpty()
    .withMessage('A reason is required when rejecting an application.')
    .isLength({ max: 500 })
    .withMessage('reason must be 500 characters or fewer.'),
];

const vendorIdParamValidator = [
  param('vendorId').isMongoId().withMessage('A valid vendor id is required.'),
];

const passBidValidator = [
  ...adminAuctionIdParamValidator,
  body('bidderId').optional().isMongoId().withMessage('A valid bidder id is required.'),
];

const recordNeftValidator = [
  body('auctionId').isMongoId().withMessage('A valid auction id is required.'),
  body('kind')
    .isIn(['AUCTION_WIN', 'BUY_NOW'])
    .withMessage('kind must be AUCTION_WIN or BUY_NOW.'),
  body('bankRef')
    .trim()
    .notEmpty()
    .withMessage('The bank transaction reference is required.')
    .isLength({ max: 120 }),
  body('method')
    .optional()
    .isIn(['NEFT', 'IMPS', 'MANUAL'])
    .withMessage('method must be NEFT, IMPS or MANUAL.'),
  // A buyer is only named for an off-platform BUY_NOW; a win's buyer is the
  // auction's winner and a reserved Buy Now's is the reserving buyer. The
  // service requires it where it is needed, since only it knows the status.
  body('buyerMobile').optional({ values: 'falsy' }).trim(),
];

const neftIdParamValidator = [
  param('id').isMongoId().withMessage('A valid settlement id is required.'),
];

const rejectNeftValidator = [
  ...neftIdParamValidator,
  body('reason')
    .trim()
    .notEmpty()
    .withMessage('A reason is required when rejecting a settlement.')
    .isLength({ max: 500 })
    .withMessage('reason must be 500 characters or fewer.'),
];

const createVendorValidator = [
  body('name').trim().notEmpty().withMessage('name is required.').isLength({ max: 120 }),
  body('email')
    .trim()
    .notEmpty()
    .withMessage('email is required.')
    .isEmail()
    .withMessage('Please provide a valid email address.')
    .normalizeEmail(),
];

const updateVendorValidator = [
  ...vendorIdParamValidator,
  body('name').optional().trim().notEmpty().isLength({ max: 120 }),
  body('email').optional().trim().isEmail().withMessage('Please provide a valid email address.').normalizeEmail(),
  body('isActive').optional().isBoolean().toBoolean(),
  body().custom((_v, { req }) => {
    if (req.body.name === undefined && req.body.email === undefined && req.body.isActive === undefined) {
      throw new Error('Provide at least one field to update.');
    }
    return true;
  }),
];

/**
 * `note` is required — same rationale as adjustCreditsValidator: admin has no
 * role separation, so the note + adminId is the entire audit story for a grant.
 */
const grantLicencesValidator = [
  ...vendorIdParamValidator,
  body('amount')
    .isInt({ min: 1 })
    .withMessage('amount must be a positive integer.')
    .toInt(),
  body('note')
    .trim()
    .notEmpty()
    .withMessage('A note is required so the grant is explainable later.')
    .isLength({ max: 500 })
    .withMessage('note must be 500 characters or fewer.'),
];

module.exports = {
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
  orderIdParamValidator,
  updateOrderValidator,
  presignedUrlValidator,
  confirmS3PhotoValidator,
  biddingKycIdParamValidator,
  rejectBiddingKycValidator,
  vendorIdParamValidator,
  createVendorValidator,
  updateVendorValidator,
  grantLicencesValidator,
  passBidValidator,
  recordNeftValidator,
  neftIdParamValidator,
  rejectNeftValidator,
};
