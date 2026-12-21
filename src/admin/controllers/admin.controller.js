const asyncHandler = require('../../helpers/asyncHandler');
const { successResponse } = require('../../helpers/apiResponse');
const httpStatus = require('../../constants/httpStatus');
const MESSAGES = require('../../constants/messages');
const adminService = require('../services/admin.service');
const vendorAdminService = require('../services/vendor.admin.service');
const subscriptionAdminService = require('../services/subscription.admin.service');
const paymentsAdminService = require('../services/payments.admin.service');
const auctionAdminService = require('../services/auction.admin.service');
const biddingKycAdminService = require('../services/biddingKyc.admin.service');
const neftSettlementAdminService = require('../services/neftSettlement.admin.service');
const orderService = require('../../services/order.service');
const settingsService = require('../../services/settings.service');
const notificationService = require('../../services/notification.service');
const appVersionService = require('../../services/appVersion.service');
const fcmProvider = require('../../services/providers/fcmProvider');
const { SETTING_DEFINITIONS } = require('../../constants/settings');
const { CAMPAIGN_STATUS } = require('../../constants/notification');

const login = asyncHandler(async (req, res) => {
  const { admin, token } = await adminService.login(req.body.email, req.body.password);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.LOGGED_IN, { admin, token });
});

const me = asyncHandler(async (req, res) => {
  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.PROFILE_FETCHED, { admin: req.admin });
});

/**
 * Returns current values alongside the definitions, so the portal can render
 * labels, descriptions and input types without hard-coding them client-side.
 */
const getSettings = asyncHandler(async (req, res) => {
  const settings = await settingsService.getAll();

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.SETTINGS_FETCHED, {
    settings,
    definitions: SETTING_DEFINITIONS,
  });
});

const updateSettings = asyncHandler(async (req, res) => {
  const { applied, settings } = await settingsService.update(req.body, req.admin._id);

  // eslint-disable-next-line no-console
  console.warn('[Admin] Settings changed', {
    by: req.admin.email,
    applied,
  });

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.SETTINGS_UPDATED, {
    settings,
    definitions: SETTING_DEFINITIONS,
  });
});

const listTransactions = asyncHandler(async (req, res) => {
  const data = await adminService.listTransactions(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.TRANSACTIONS_FETCHED, data);
});

const getPaymentsSummary = asyncHandler(async (req, res) => {
  const data = await paymentsAdminService.getPaymentsSummary(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.PAYMENTS_SUMMARY_FETCHED, data);
});

const listPaymentsDetailed = asyncHandler(async (req, res) => {
  const data = await paymentsAdminService.listPaymentsDetailed(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.PAYMENTS_FETCHED, data);
});

const listImeiChecks = asyncHandler(async (req, res) => {
  const data = await adminService.listImeiChecks(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.IMEI_CHECKS_FETCHED, data);
});

const listUsers = asyncHandler(async (req, res) => {
  const data = await adminService.listUsers(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.USERS_FETCHED, data);
});

const getUser = asyncHandler(async (req, res) => {
  const data = await adminService.getUserDetail(req.params.userId);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.USER_FETCHED, data);
});

const resetUserKyc = asyncHandler(async (req, res) => {
  const user = await adminService.resetUserKyc(req.params.userId);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.KYC_RESET, { user });
});

/* ------------------------------------------------------------------ *
 * Notifications
 * ------------------------------------------------------------------ */

/**
 * Sends a push + inbox notification to a chosen audience.
 *
 * Small audiences finish before this responds and come back COMPLETED with real
 * numbers; larger ones return QUEUED and finish in the background — poll
 * GET /admin/notifications/campaigns/:campaignId for progress either way.
 *
 * `pushEnabled: false` in the response means the server has no Firebase
 * credentials: the notifications were still written to every recipient's inbox,
 * but no device was woken. Surfacing it here stops an operator from concluding
 * the send worked when nobody's phone buzzed.
 */
const sendNotification = asyncHandler(async (req, res) => {
  const campaign = await notificationService.sendCampaign({
    ...req.body,
    adminId: req.admin._id,
  });

  // eslint-disable-next-line no-console
  console.warn('[Admin] Notification broadcast', {
    by: req.admin.email,
    campaignId: String(campaign._id),
    targeted: campaign.stats.targeted,
    mode: campaign.audience.mode,
  });

  const completed = campaign.status === CAMPAIGN_STATUS.COMPLETED;

  const message = campaign.stats.targeted === 0
    ? MESSAGES.NOTIFICATION.NO_AUDIENCE
    : (completed ? MESSAGES.NOTIFICATION.SENT : MESSAGES.NOTIFICATION.QUEUED);

  successResponse(res, httpStatus.OK, message, {
    campaign,
    pushEnabled: fcmProvider.isConfigured(),
  });
});

const listCampaigns = asyncHandler(async (req, res) => {
  const data = await notificationService.listCampaigns(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.NOTIFICATION.CAMPAIGNS_FETCHED, data);
});

const getCampaign = asyncHandler(async (req, res) => {
  const campaign = await notificationService.getCampaign(req.params.campaignId);

  successResponse(res, httpStatus.OK, MESSAGES.NOTIFICATION.CAMPAIGN_FETCHED, { campaign });
});

/* ------------------------------------------------------------------ *
 * App versions
 * ------------------------------------------------------------------ */

const listAppVersions = asyncHandler(async (req, res) => {
  const versions = await appVersionService.listConfigs();

  successResponse(res, httpStatus.OK, MESSAGES.APP_VERSION.FETCHED, { versions });
});

/**
 * Publishes a release for one platform, and optionally tells users about it.
 *
 * `notify: true` folds the announcement into the same call, because publishing
 * and announcing are one action in practice and doing them separately invites
 * forgetting the second half. The push goes only to users whose registered
 * device is behind the new version.
 */
const upsertAppVersion = asyncHandler(async (req, res) => {
  const { notify, ...patch } = req.body;

  const version = await appVersionService.upsertConfig(
    req.params.platform,
    patch,
    req.admin._id
  );

  // eslint-disable-next-line no-console
  console.warn('[Admin] App version published', {
    by: req.admin.email,
    platform: version.platform,
    latestVersion: version.latestVersion,
    minSupportedVersion: version.minSupportedVersion,
    mandatory: version.mandatory,
  });

  let campaign = null;
  if (notify) {
    ({ campaign } = await appVersionService.notifyOutdatedUsers({
      platform: version.platform,
      adminId: req.admin._id,
    }));
  }

  successResponse(res, httpStatus.OK, MESSAGES.APP_VERSION.SAVED, {
    version,
    campaign,
    pushEnabled: fcmProvider.isConfigured(),
  });
});

/** Announces the published release on its own, without editing it. */
const notifyAppUpdate = asyncHandler(async (req, res) => {
  const { campaign, config } = await appVersionService.notifyOutdatedUsers({
    platform: req.params.platform,
    title: req.body.title,
    body: req.body.body,
    adminId: req.admin._id,
  });

  successResponse(res, httpStatus.OK, MESSAGES.APP_VERSION.UPDATE_NOTIFIED, {
    campaign,
    version: config,
    pushEnabled: fcmProvider.isConfigured(),
  });
});

const getStats = asyncHandler(async (req, res) => {
  const stats = await adminService.getStats();

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.STATS_FETCHED, stats);
});

/* ---------------------------------------------------------------- *
 * Credit packs — catalogue, customer credits, revenue.
 * Everything a customer pays or receives is edited here rather than in
 * code. See SUBSCRIPTION_DESIGN.md §8.
 * ---------------------------------------------------------------- */

const listPlans = asyncHandler(async (req, res) => {
  const data = await subscriptionAdminService.listPlans();

  successResponse(res, httpStatus.OK, MESSAGES.PLAN.FETCHED, data);
});

const createPlan = asyncHandler(async (req, res) => {
  const data = await subscriptionAdminService.createPlan(req.body, req.admin._id);

  successResponse(res, httpStatus.CREATED, MESSAGES.PLAN.CREATED, data);
});

const updatePlan = asyncHandler(async (req, res) => {
  const data = await subscriptionAdminService.updatePlan(
    req.params.planId,
    req.body,
    req.admin._id
  );

  successResponse(res, httpStatus.OK, MESSAGES.PLAN.UPDATED, data);
});

const getUserEntitlement = asyncHandler(async (req, res) => {
  const data = await subscriptionAdminService.getUserEntitlement(req.params.userId);

  successResponse(res, httpStatus.OK, MESSAGES.ENTITLEMENT.FETCHED, data);
});

const adjustCredits = asyncHandler(async (req, res) => {
  const data = await subscriptionAdminService.adjustCredits(
    req.params.userId,
    { feature: req.body.feature, delta: req.body.delta, note: req.body.note },
    req.admin._id
  );

  successResponse(res, httpStatus.OK, MESSAGES.ENTITLEMENT.ADJUSTED, data);
});

const listPlanPayments = asyncHandler(async (req, res) => {
  const data = await subscriptionAdminService.listPlanPayments(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.SUBSCRIPTION.PURCHASES_FETCHED, data);
});

/* ---------------------------------------------------------------- *
 * Auctions. Read-only visibility, plus the one write an operator
 * genuinely needs: taking a listing down.
 * ---------------------------------------------------------------- */

const listAuctions = asyncHandler(async (req, res) => {
  const data = await auctionAdminService.listAuctions(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.LIST_FETCHED, data);
});

const listReservedBuyNow = asyncHandler(async (req, res) => {
  const data = await auctionAdminService.listReservedBuyNow({ search: req.query.search });

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.RESERVED_BUY_NOW_FETCHED, data);
});

const getAuctionDetail = asyncHandler(async (req, res) => {
  const data = await auctionAdminService.getAuction(req.params.auctionId);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.FETCHED, data);
});

const getAuctionBids = asyncHandler(async (req, res) => {
  const data = await auctionAdminService.getBids(req.params.auctionId, req.query);

  successResponse(res, httpStatus.OK, MESSAGES.BID.HISTORY_FETCHED, data);
});

const takeDownAuction = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.takeDown(
    req.params.auctionId,
    { reason: req.body.reason },
    req.admin._id
  );

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.CANCELLED, { auction });
});

/* ---- Grest's own listings ---------------------------------------- */

/**
 * Looks a handset up in Blancco before it is listed. Doubles as form prefill,
 * so an operator types an IMEI rather than a specification.
 */
const lookupDeviceImei = asyncHandler(async (req, res) => {
  const data = await auctionAdminService.lookupImei(req.body.imei);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.LOOKUP_OK, data);
});

const createListing = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.createListing(req.body, req.admin._id);

  successResponse(res, httpStatus.CREATED, MESSAGES.AUCTION.CREATED, { auction });
});

const addListingPhotos = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.addPhotos(req.params.auctionId, req.files);

  successResponse(res, httpStatus.CREATED, MESSAGES.AUCTION.PHOTOS_ADDED, { auction });
});

const getPresignedUrl = asyncHandler(async (req, res) => {
  const result = await auctionAdminService.getPresignedUrl(req.params.auctionId, req.body);

  successResponse(res, httpStatus.OK, 'Presigned URL generated', result);
});

const confirmS3Photo = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.confirmS3Photo(req.params.auctionId, req.body);

  successResponse(res, httpStatus.CREATED, MESSAGES.AUCTION.PHOTOS_ADDED, { auction });
});

const deleteListing = asyncHandler(async (req, res) => {
  const data = await auctionAdminService.deleteListing(req.params.auctionId, req.admin._id, {
    allowLive: req.query.live === 'true',
  });

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.LISTING_DELETED, data);
});

const removeListingPhoto = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.removePhoto(req.params.auctionId, req.params.photoId);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.PHOTO_REMOVED, { auction });
});

const updateListing = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.updateListing(req.params.auctionId, req.body);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.UPDATED, { auction });
});

const publishListing = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.publishListing(req.params.auctionId);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.PUBLISHED, { auction });
});

const relistAuction = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.relist(req.params.auctionId, req.admin._id);

  successResponse(res, httpStatus.CREATED, MESSAGES.AUCTION.RELISTED, { auction });
});

const rebidAuction = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.rebid(req.params.auctionId, req.admin._id);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.REBID, { auction });
});

const reopenAuctionPayment = asyncHandler(async (req, res) => {
  const auction = await auctionAdminService.reopenPayment(req.params.auctionId, req.admin._id);

  successResponse(res, httpStatus.OK, MESSAGES.AUCTION.PAYMENT_REOPENED, { auction });
});

const PASS_MESSAGE = {
  PASSED_DOWN: MESSAGES.AUCTION.BID_PASSED,
  AWARDED: MESSAGES.AUCTION.BID_AWARDED,
  ENDED_EXPIRED: MESSAGES.AUCTION.PASS_NO_BIDDER,
  WIN_RESTORED: MESSAGES.AUCTION.WIN_RESTORED,
};

const passAuctionBid = asyncHandler(async (req, res) => {
  const { auction, action } = await auctionAdminService.passOrReopen(
    req.params.auctionId,
    req.admin._id,
    { bidderId: req.body.bidderId }
  );

  successResponse(res, httpStatus.OK, PASS_MESSAGE[action] || MESSAGES.AUCTION.BID_PASSED, { auction });
});

/* ---- Orders ------------------------------------------------------- */

const listOrders = asyncHandler(async (req, res) => {
  const data = await orderService.list(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.ORDER.LIST_FETCHED, data);
});

const updateOrder = asyncHandler(async (req, res) => {
  const order = await orderService.updateFulfilment(
    req.params.orderId,
    { status: req.body.status, note: req.body.note },
    req.admin._id
  );

  successResponse(res, httpStatus.OK, MESSAGES.ORDER.UPDATED, { order });
});

const vendorSettlement = asyncHandler(async (req, res) => {
  const data = await orderService.vendorSettlement();

  successResponse(res, httpStatus.OK, MESSAGES.ORDER.SETTLEMENT_FETCHED, { settlements: data });
});

const getAuctionStats = asyncHandler(async (req, res) => {
  const stats = await auctionAdminService.getStats();

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.STATS_FETCHED, stats);
});

/* ---------------------------------------------------------------- *
 * Bidding KYC review
 * ---------------------------------------------------------------- */

const listBiddingKyc = asyncHandler(async (req, res) => {
  const data = await biddingKycAdminService.list(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.BIDDING_KYC.LIST_FETCHED, data);
});

const getBiddingKyc = asyncHandler(async (req, res) => {
  const application = await biddingKycAdminService.getOne(req.params.id);

  successResponse(res, httpStatus.OK, MESSAGES.BIDDING_KYC.FETCHED, { application });
});

const approveBiddingKyc = asyncHandler(async (req, res) => {
  const application = await biddingKycAdminService.approve(req.params.id, req.admin._id);

  successResponse(res, httpStatus.OK, MESSAGES.BIDDING_KYC.APPROVED, { application });
});

const rejectBiddingKyc = asyncHandler(async (req, res) => {
  const application = await biddingKycAdminService.reject(
    req.params.id,
    req.body.reason,
    req.admin._id
  );

  successResponse(res, httpStatus.OK, MESSAGES.BIDDING_KYC.REJECTED, { application });
});

/* ---- NEFT / off-platform settlement (maker-checker) --------------- */

const recordNeftSettlement = asyncHandler(async (req, res) => {
  const settlement = await neftSettlementAdminService.record(req.body, req.admin._id);

  successResponse(res, httpStatus.CREATED, MESSAGES.ADMIN.NEFT_RECORDED, { settlement });
});

const listNeftSettlements = asyncHandler(async (req, res) => {
  const data = await neftSettlementAdminService.list(req.query);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.NEFT_LIST_FETCHED, data);
});

const approveNeftSettlement = asyncHandler(async (req, res) => {
  const settlement = await neftSettlementAdminService.approve(req.params.id, req.admin._id);

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.NEFT_APPROVED, { settlement });
});

const rejectNeftSettlement = asyncHandler(async (req, res) => {
  const settlement = await neftSettlementAdminService.reject(
    req.params.id,
    req.body.reason,
    req.admin._id
  );

  successResponse(res, httpStatus.OK, MESSAGES.ADMIN.NEFT_REJECTED, { settlement });
});

/* ---- Vendor licence management ------------------------------------ */

const createVendor = asyncHandler(async (req, res) => {
  const { vendor, apiKey } = await vendorAdminService.createVendor(req.body);
  console.warn('[Admin] Vendor created', { vendorId: vendor.id, email: vendor.email, adminId: req.admin._id });
  successResponse(res, httpStatus.CREATED, MESSAGES.VENDOR.CREATED, { vendor, apiKey });
});

const listVendors = asyncHandler(async (req, res) => {
  const data = await vendorAdminService.listVendors(req.query);
  successResponse(res, httpStatus.OK, MESSAGES.VENDOR.LIST_FETCHED, data);
});

const getVendor = asyncHandler(async (req, res) => {
  const data = await vendorAdminService.getVendor(req.params.vendorId);
  successResponse(res, httpStatus.OK, MESSAGES.VENDOR.FETCHED, data);
});

const updateVendor = asyncHandler(async (req, res) => {
  const data = await vendorAdminService.updateVendor(req.params.vendorId, req.body);
  console.warn('[Admin] Vendor updated', { vendorId: req.params.vendorId, adminId: req.admin._id });
  successResponse(res, httpStatus.OK, MESSAGES.VENDOR.UPDATED, data);
});

const grantVendorLicences = asyncHandler(async (req, res) => {
  const data = await vendorAdminService.grantLicences(req.params.vendorId, req.body.amount, {
    adminId: req.admin._id,
    note: req.body.note,
  });
  console.warn('[Admin] Vendor licences granted', { vendorId: req.params.vendorId, amount: req.body.amount, adminId: req.admin._id });
  successResponse(res, httpStatus.OK, MESSAGES.VENDOR.LICENCES_GRANTED, data);
});

const getVendorLedger = asyncHandler(async (req, res) => {
  const data = await vendorAdminService.getLedger(req.params.vendorId, req.query);
  successResponse(res, httpStatus.OK, MESSAGES.VENDOR.LEDGER_FETCHED, data);
});

module.exports = {
  deleteListing,
  listReservedBuyNow,
  login,
  me,
  getSettings,
  updateSettings,
  listTransactions,
  getPaymentsSummary,
  listPaymentsDetailed,
  listImeiChecks,
  listUsers,
  getUser,
  getStats,
  sendNotification,
  listCampaigns,
  getCampaign,
  listAppVersions,
  upsertAppVersion,
  notifyAppUpdate,
  listPlans,
  createPlan,
  updatePlan,
  getUserEntitlement,
  adjustCredits,
  listPlanPayments,
  listAuctions,
  getAuctionDetail,
  getAuctionBids,
  takeDownAuction,
  getAuctionStats,
  lookupDeviceImei,
  createListing,
  addListingPhotos,
  getPresignedUrl,
  confirmS3Photo,
  removeListingPhoto,
  updateListing,
  publishListing,
  relistAuction,
  rebidAuction,
  reopenAuctionPayment,
  passAuctionBid,
  listOrders,
  updateOrder,
  vendorSettlement,
  listBiddingKyc,
  getBiddingKyc,
  approveBiddingKyc,
  rejectBiddingKyc,
  recordNeftSettlement,
  listNeftSettlements,
  approveNeftSettlement,
  rejectNeftSettlement,
  createVendor,
  listVendors,
  getVendor,
  updateVendor,
  grantVendorLicences,
  getVendorLedger,
  resetUserKyc,
};
