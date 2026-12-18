const crypto = require('crypto');
const Auction = require('../../models/Auction.model');
const Bid = require('../../models/Bid.model');
const Payment = require('../../models/Payment.model');
const Order = require('../../models/Order.model');
const NeftSettlement = require('../../models/NeftSettlement.model');
const { NEFT_SETTLEMENT_STATUS } = require('../../models/NeftSettlement.model');
const { PAYMENT_PURPOSE } = require('../../constants/entitlementEnums');
const User = require('../../models/User.model');
const auctionService = require('../../services/auction.service');
const bidService = require('../../services/bid.service');
const blanccoProvider = require('../../services/providers/blanccoProvider');
const uploadService = require('../../services/upload.service');
const settingsService = require('../../services/settings.service');
const { SETTING_KEYS } = require('../../constants/settings');
const notificationService = require('../../services/notification.service');
const auctionCloser = require('../../services/auctionCloser.service');
const { NOTIFICATION_TYPE } = require('../../constants/notification');
const {
  AUCTION_STATUS,
  BID_STATUS,
  CLOSED_STATUSES,
  SELLER_TYPE,
  FULFILMENT_STATUS,
} = require('../../constants/auctionEnums');
const { PAYMENT_STATUS } = require('../../constants/walletEnums');
const ApiError = require('../../utils/apiError');
const { deviceSearchQuery } = require('../../utils/deviceSearch');
const { dateRangeFilter, dateSort } = require('../../utils/listFilters');
const httpStatus = require('../../constants/httpStatus');
const MESSAGES = require('../../constants/messages');

/* eslint-disable no-console */

/**
 * Auction moderation for the portal.
 *
 * Deliberately NOT a second way to run auctions: an admin cannot bid, change a
 * price, or pick a winner. The only write here is taking a listing down, which
 * is the one thing a marketplace operator genuinely has to be able to do —
 * a stolen handset, a fraudulent listing, an abusive description.
 *
 * Everything else is read-only visibility.
 */

const paginate = ({ page = 1, limit = 20 }) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  return { safePage, safeLimit, skip: (safePage - 1) * safeLimit };
};


/** Every auction, filterable. Includes drafts, which customers never see. */
const listAuctions = async ({
  page,
  limit,
  status = null,
  sellerId = null,
  search = null,
  from = null,
  to = null,
  sort = 'newest',
} = {}) => {
  const { safePage, safeLimit, skip } = paginate({ page, limit });

  const query = { ...dateRangeFilter('endAt', from, to) };
  if (status) query.status = { $in: String(status).split(',').map((s) => s.trim()) };
  if (sellerId) query.sellerId = sellerId;
  const deviceFilter = deviceSearchQuery(search);
  if (deviceFilter) Object.assign(query, deviceFilter);

  const [items, total] = await Promise.all([
    Auction.find(query)
      .sort(dateSort('endAt', sort))
      .skip(skip)
      .limit(safeLimit)
      .populate('sellerId', 'name mobile userType')
      .populate('winnerId', 'name mobile')
      .lean(),
    Auction.countDocuments(query),
  ]);

  return {
    items,
    serverTime: new Date(),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
};

/** One auction with everything an operator needs to judge it. */
const getAuction = async (auctionId) => {
  const auction = await Auction.findById(auctionId)
    .populate('sellerId', 'name mobile userType kycCompleted')
    .populate('winnerId', 'name mobile')
    .lean();

  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  const recentBids = await Bid.find({ auctionId })
    .sort({ createdAt: -1 })
    .limit(20)
    .populate('bidderId', 'name mobile companyName')
    .lean();

  // Name the archived bidders in each past round (no-op when there are none) so
  // the detail page can show who took part in earlier re-bid rounds.
  if (auction.bidRounds?.length) {
    await Auction.populate(auction, {
      path: 'bidRounds.bids.bidderId',
      select: 'name mobile companyName',
    });
  }

  return { auction, recentBids, serverTime: new Date() };
};

/** An auction's full bid history, with bidders identified. */
const getBids = async (auctionId, { page, limit } = {}) => {
  const { safePage, safeLimit, skip } = paginate({ page, limit });

  const [items, total] = await Promise.all([
    Bid.find({ auctionId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(safeLimit)
      .populate('bidderId', 'name mobile companyName')
      .lean(),
    Bid.countDocuments({ auctionId }),
  ]);

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
};

/**
 * Takes a listing down.
 *
 * Unlike the seller's own cancel, this works even when the auction has bids —
 * that is the whole point: a stolen handset must come down mid-auction, not
 * after it sells. Everyone who bid is told, because they are entitled to know
 * an auction they were committed to has been pulled.
 *
 * `reason` is required by the validator: taking someone's listing down without
 * a recorded reason is not something an operator should be able to do quietly.
 */
const takeDown = async (auctionId, { reason }, adminId) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (CLOSED_STATUSES.includes(auction.status) && auction.status !== AUCTION_STATUS.PAYMENT_PENDING) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.ALREADY_CLOSED);
  }

  const claimed = await Auction.findOneAndUpdate(
    { _id: auctionId, status: auction.status },
    {
      status: AUCTION_STATUS.CANCELLED,
      cancelledReason: reason,
      closedAt: new Date(),
    },
    { new: true }
  );

  if (!claimed) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.ALREADY_CLOSED);

  const label = `${claimed.device?.brand || ''} ${claimed.device?.model || ''}`.trim() || 'a device';
  const bidders = await Bid.distinct('bidderId', { auctionId });

  const tell = async (userId, title, body) => {
    try {
      await notificationService.notifyUser(userId, {
        title,
        body,
        type: NOTIFICATION_TYPE.AUCTION,
        data: { auctionId: String(claimed._id), outcome: AUCTION_STATUS.CANCELLED },
      });
    } catch (err) {
      console.error('[Auction] takedown notification failed', String(userId), err.message);
    }
  };

  await tell(
    claimed.sellerId,
    'Your listing was removed',
    `${label} was taken down by our team. Reason: ${reason}`
  );

  await Promise.all(
    bidders.map((id) =>
      tell(id, 'An auction you bid on was removed', `${label} was taken down and will not be sold.`)
    )
  );

  console.log('[Auction] taken down', String(claimed._id), 'by admin', String(adminId), '-', reason);

  return auctionService.decorate(claimed, {});
};

/* ------------------------------------------------------------------ *
 * Grest's own listings
 * ------------------------------------------------------------------ */

const PLATFORM_SELLER_MOBILE = '0000000000';

/**
 * The account that owns Grest's own listings.
 *
 * `Auction.sellerId` is a required ref to a User, and making it nullable would
 * mean touching every query, populate and index that assumes a seller exists.
 * A single system account is the cheaper answer: everything downstream keeps
 * working, and `sellerType` is what actually distinguishes a platform listing.
 *
 * Created on first use so a fresh database needs no seeding. It is not a real
 * account — the mobile is unreachable and it has no auth tokens — so nobody can
 * sign in as it.
 */
const getPlatformSeller = async () => {
  const existing = await User.findOne({ mobile: PLATFORM_SELLER_MOBILE });
  if (existing) return existing;

  try {
    return await User.create({
      mobile: PLATFORM_SELLER_MOBILE,
      countryCode: '+91',
      name: 'Grest',
      isMobileVerified: true,
      kycCompleted: true,
    });
  } catch (err) {
    // Two admins creating a listing at the same moment raced us.
    if (err.code === 11000) return User.findOne({ mobile: PLATFORM_SELLER_MOBILE });
    throw err;
  }
};

/**
 * Shapes a Blancco report for storage on a listing.
 *
 * Only what a buyer or an operator actually needs is kept. The full payload is
 * not stored on the auction — Blancco holds it, and `reportId` is the way back
 * to it — so a listing document stays a listing rather than a copy of a vendor
 * system.
 */
const toDiagnosisReport = (report) => ({
  grade: report.grade,
  imei: report.device.imei,
  reportId: report.reportId,
  diagnosedAt: report.diagnosedAt,
  source: report.sourceVersion ? `${report.source} ${report.sourceVersion}` : report.source,
  properties: {
    modelName: report.device.marketName || report.device.model,
    manufacturer: report.device.manufacturer,
    color: report.device.color,
    ram: report.device.ram,
    serial: report.device.serial,
    osVersion: report.device.firmwareVersion,
    modelNumber: report.device.modelNumber,
  },
  locks: report.locks,
  battery: {
    healthPercent: report.battery.healthPercent,
    cycles: report.battery.cycles,
    designCapacityMah: report.battery.designCapacityMah,
    currentCapacityMah: report.battery.currentCapacityMah,
  },
  passed: report.passed,
  failed: report.failed,
  skipped: report.skipped,
  total: report.total,
  // Flattened for display. The raw per-test vocabulary stays out of the app.
  tests: report.tests.map((t) => ({ name: t.name, result: t.result })),
});

/**
 * Looks a handset up in Blancco by IMEI, for the admin "add a device" screen.
 *
 * This is a READ of a report Blancco's app already produced — it does not run
 * a diagnosis. A device that has never been through that app has no report,
 * which is a 404 here rather than an error: nothing is broken.
 *
 * The response doubles as form prefill (make, model, colour, RAM) so an
 * operator types an IMEI rather than a specification.
 */
const lookupImei = async (imei) => {
  if (!blanccoProvider.isConfigured()) {
    throw new ApiError(httpStatus.SERVICE_UNAVAILABLE, MESSAGES.AUCTION.DIAGNOSIS_NOT_CONFIGURED);
  }

  const outcome = await blanccoProvider.diagnose({ imei });

  if (outcome.resultStatus === blanccoProvider.RESULT_STATUS.ERROR) {
    throw new ApiError(httpStatus.BAD_GATEWAY, MESSAGES.AUCTION.DIAGNOSIS_LOOKUP_FAILED);
  }
  if (outcome.resultStatus !== blanccoProvider.RESULT_STATUS.SUCCESS || !outcome.result) {
    throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.DIAGNOSIS_NO_REPORT, [
      { field: 'imei', message: MESSAGES.AUCTION.DIAGNOSIS_NO_REPORT, imei: String(imei) },
    ]);
  }

  const report = outcome.result;

  return {
    report: toDiagnosisReport(report),
    // Everything the create-listing form can fill in for itself.
    prefill: {
      device: {
        brand: report.device.manufacturer ? report.device.manufacturer.split(',')[0].trim() : null,
        model: report.device.marketName || report.device.model,
        color: report.device.color,
        imei: report.device.imei,
      },
      grade: report.grade,
      batteryHealthPercent: report.battery.healthPercent,
    },
    // Surfaced separately so the portal can refuse to list before the operator
    // has done the work of composing a draft.
    sellable: report.grade !== 'LOCKED',
    locks: report.locks,
  };
};

/**
 * Creates a Grest listing as a draft. Same validation and lifecycle as a vendor
 * listing — it just belongs to the platform account and is marked PLATFORM, so
 * publishing it is never charged a listing credit.
 *
 * When the payload carries an IMEI and no report of its own, Blancco is asked
 * for one and it is attached. Best-effort: a device Blancco has never seen is
 * still a device Grest can sell, so a miss leaves the listing unverified rather
 * than refusing to create it.
 */
const createListing = async (payload, adminId) => {
  const seller = await getPlatformSeller();

  let diagnosisReport = payload.diagnosisReport || null;

  if (!diagnosisReport && payload.device?.imei && blanccoProvider.isConfigured()) {
    try {
      const outcome = await blanccoProvider.diagnose({ imei: payload.device.imei });
      if (outcome.resultStatus === blanccoProvider.RESULT_STATUS.SUCCESS && outcome.result) {
        diagnosisReport = toDiagnosisReport(outcome.result);
      }
    } catch (err) {
      console.error('[Auction] Blancco lookup failed on create', payload.device.imei, err.message);
    }
  }

  const auction = await Auction.create({
    sellerId: seller._id,
    sellerType: SELLER_TYPE.PLATFORM,
    status: AUCTION_STATUS.DRAFT,
    device: payload.device,
    condition: payload.condition,
    conditionNotes: payload.conditionNotes || null,
    diagnosisReport,
    // The report wins over a typed battery reading.
    manualBatteryHealthPercent: diagnosisReport ? null : payload.manualBatteryHealthPercent ?? null,
    photos: payload.photos || [],
    startPricePaise: payload.startPricePaise,
    bidIncrementPaise: payload.bidIncrementPaise,
    buyNowPricePaise: payload.buyNowPricePaise ?? null,
    startAt: payload.startAt,
    endAt: payload.endAt,
  });

  console.log('[Auction] platform listing created', String(auction._id), 'by admin', String(adminId));

  return auctionService.decorate(auction, { viewerId: seller._id });
};

const EDITABLE = [
  'device',
  'condition',
  'conditionNotes',
  'diagnosisReport',
  'manualBatteryHealthPercent',
  'photos',
  'startPricePaise',
  'bidIncrementPaise',
  'buyNowPricePaise',
  'startAt',
  'endAt',
];

// Statuses an operator can still edit a listing from. Wider than DRAFT — LIVE
// (bidding open) and BUY_NOW_RESERVED (a buyer mid-checkout) are editable too,
// on explicit product instruction, so listings can be corrected after bids
// exist. Mirrors EDITABLE_STATUSES in the seller-facing auction.service.
const EDITABLE_STATUSES = [
  AUCTION_STATUS.DRAFT,
  AUCTION_STATUS.LIVE,
  AUCTION_STATUS.BUY_NOW_RESERVED,
];

/**
 * Uploads device photos onto a Grest draft.
 *
 * The portal posts the files and this server puts them in S3, rather than the
 * browser uploading directly: that would mean handing the admin portal its own
 * AWS credentials, and the bucket is already reachable from here. Files are
 * held in memory and streamed straight out — they never touch local disk.
 */
const addPhotos = async (auctionId, files) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (!EDITABLE_STATUSES.includes(auction.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_EDITABLE);
  }
  if (!files || files.length === 0) {
    throw new ApiError(httpStatus.UNPROCESSABLE_ENTITY, MESSAGES.AUCTION.NO_FILES);
  }

  const maxPhotos = await settingsService.get(SETTING_KEYS.AUCTION_MAX_PHOTOS);
  if (auction.photos.length + files.length > maxPhotos) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.AUCTION.TOO_MANY_PHOTOS, [
      {
        field: 'photos',
        message: `A listing may carry at most ${maxPhotos} photos.`,
        current: auction.photos.length,
        max: maxPhotos,
      },
    ]);
  }

  const uploaded = [];
  for (const file of files) {
    const publicId = `${auction._id}-${crypto.randomBytes(6).toString('hex')}`;
    // Sequential: these are multi-megabyte uploads and firing eight at once
    // buys nothing but memory pressure on a small instance.
    // eslint-disable-next-line no-await-in-loop
    const stored = await uploadService.uploadAuctionPhoto(file.buffer, publicId, file.mimetype);
    uploaded.push({ url: stored.url, publicId: stored.publicId });
  }

  auction.photos.push(...uploaded);
  await auction.save();

  return auctionService.decorate(auction, { viewerId: auction.sellerId });
};

/**
 * Generates a presigned URL for direct S3 upload.
 *
 * The frontend uses this URL to upload directly to S3 without the server
 * handling the file bytes. The URL is valid for 15 minutes.
 */
const getPresignedUrl = async (auctionId, { filename, contentType }) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (!EDITABLE_STATUSES.includes(auction.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_EDITABLE);
  }

  const maxPhotos = await settingsService.get(SETTING_KEYS.AUCTION_MAX_PHOTOS);
  if (auction.photos.length >= maxPhotos) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.AUCTION.TOO_MANY_PHOTOS, [
      {
        field: 'photos',
        message: `A listing may carry at most ${maxPhotos} photos.`,
        current: auction.photos.length,
        max: maxPhotos,
      },
    ]);
  }

  // Generate S3 key: auctions/{auctionId}/{timestamp}-{randomId}.{ext}
  const timestamp = Date.now();
  const randomId = crypto.randomBytes(6).toString('hex');
  const ext = filename.split('.').pop() || 'jpg';
  const s3Key = `auctions/${auctionId}/${timestamp}-${randomId}.${ext}`;

  // Generate presigned URL valid for 15 minutes
  const presignedUrl = await uploadService.getPresignedUploadUrl(s3Key, contentType);

  return {
    url: presignedUrl.url,
    key: s3Key,
    expiresIn: presignedUrl.expiresIn || 900, // 15 minutes default
  };
};

/** Confirms an S3 direct upload and adds it to the listing. */
const confirmS3Photo = async (auctionId, { s3Key, filename, contentType, size }) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (!EDITABLE_STATUSES.includes(auction.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_EDITABLE);
  }

  const maxPhotos = await settingsService.get(SETTING_KEYS.AUCTION_MAX_PHOTOS);
  if (auction.photos.length >= maxPhotos) {
    throw new ApiError(httpStatus.BAD_REQUEST, MESSAGES.AUCTION.TOO_MANY_PHOTOS, [
      {
        field: 'photos',
        message: `A listing may carry at most ${maxPhotos} photos.`,
        current: auction.photos.length,
        max: maxPhotos,
      },
    ]);
  }

  // Build the S3 URL — assumes the bucket and region from env
  const s3BucketUrl = `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com`;
  const photoUrl = `${s3BucketUrl}/${s3Key}`;

  // Add the photo reference to the listing
  auction.photos.push({
    url: photoUrl,
    publicId: s3Key,
  });

  await auction.save();

  console.log('[Auction] S3 photo confirmed', String(auction._id), 's3Key:', s3Key);

  return auctionService.decorate(auction, { viewerId: auction.sellerId });
};

/** Removes one photo from a draft, and the stored object behind it. */
const removePhoto = async (auctionId, photoId) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (!EDITABLE_STATUSES.includes(auction.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_EDITABLE);
  }

  const photo = auction.photos.id(photoId);
  if (!photo) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.PHOTO_NOT_FOUND);

  const { publicId } = photo;
  photo.deleteOne();
  await auction.save();

  // Best-effort: the listing is already correct, and a storage hiccup must not
  // fail the request. Worst case the object is orphaned, not wrongly shown.
  try {
    await uploadService.deleteProfileImage(publicId);
  } catch (err) {
    console.error('[Auction] failed to delete photo object', publicId, err.message);
  }

  return auctionService.decorate(auction, { viewerId: auction.sellerId });
};

/**
 * Every device currently reserved by a Buy Now click (BUY_NOW_RESERVED), with
 * what an operator needs to chase or settle it: the buyer, the order the click
 * created (shipping address), the open Razorpay checkout, and any NEFT
 * settlement recorded against it. Soonest-to-lapse first; reservations held
 * for a pending NEFT (no deadline) come last.
 */
const listReservedBuyNow = async ({ search = null } = {}) => {
  const auctions = await Auction.find({
    status: AUCTION_STATUS.BUY_NOW_RESERVED,
    ...(deviceSearchQuery(search) || {}),
  })
    .populate('winnerId', 'name mobile countryCode companyName')
    .populate('sellerId', 'name mobile companyName')
    .lean();

  const ids = auctions.map((a) => a._id);
  const [orders, payments, settlements] = await Promise.all([
    Order.find({ auctionId: { $in: ids } }).sort({ createdAt: -1 }).lean(),
    Payment.find({ auctionId: { $in: ids }, purpose: PAYMENT_PURPOSE.AUCTION })
      .sort({ createdAt: -1 })
      .lean(),
    NeftSettlement.find({ auctionId: { $in: ids }, status: { $ne: NEFT_SETTLEMENT_STATUS.REJECTED } })
      .populate('createdBy', 'email name')
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const firstFor = (rows, auction, extra = () => true) =>
    rows.find((r) => String(r.auctionId) === String(auction._id) && extra(r)) || null;
  const isBuyer = (auction) => (r) => String(r.buyerId ?? r.userId) === String(auction.winnerId?._id);

  const items = auctions.map((a) => {
    const order = firstFor(orders, a, isBuyer(a));
    const payment = firstFor(payments, a, isBuyer(a));
    const neft = firstFor(settlements, a);
    return {
      id: String(a._id),
      device: a.device,
      photo: a.photos?.[0]?.url || null,
      sellerType: a.sellerType,
      seller: a.sellerId,
      buyer: a.winnerId,
      pricePaise: a.salePricePaise ?? a.buyNowPricePaise,
      paymentDueAt: a.paymentDueAt,
      heldForNeft: !a.paymentDueAt && neft?.status === NEFT_SETTLEMENT_STATUS.PENDING,
      endAt: a.endAt,
      order: order && {
        id: String(order._id),
        shippingAddress: order.shippingAddress,
        createdAt: order.createdAt,
      },
      razorpay: payment && {
        orderId: payment.razorpayOrderId,
        status: payment.status,
        expiresAt: payment.expiresAt,
      },
      neft: neft && {
        id: String(neft._id),
        status: neft.status,
        bankRef: neft.bankRef,
        method: neft.method,
        amountPaise: neft.amountPaise,
        createdAt: neft.createdAt,
        createdBy: neft.createdBy,
      },
    };
  });

  const due = (i) => (i.paymentDueAt ? new Date(i.paymentDueAt).getTime() : Infinity);
  items.sort((x, y) => due(x) - due(y));

  return { items, total: items.length };
};

// Statuses a listing can be deleted from: anything not sold and not in play.
// Refused: SOLD, LIVE (open for bidding), and BUY_NOW_RESERVED / PAYMENT_PENDING
// (a buyer is paying right now, so money can land at any moment).
const DELETABLE_STATUSES = Object.freeze([
  AUCTION_STATUS.DRAFT,
  AUCTION_STATUS.SCHEDULED,
  AUCTION_STATUS.ENDED_NO_BIDS,
  AUCTION_STATUS.PAYMENT_EXPIRED,
  AUCTION_STATUS.CANCELLED,
]);

/**
 * Deletes a listing that is not sold and not in play, with its bids, its unpaid
 * orders and the stored photo objects behind it.
 *
 * Payment rows are NOT deleted: they are the record of Razorpay orders. A
 * listing with a PAID payment or a paid order is refused outright — money has
 * moved, so it must stay.
 *
 * The delete is conditional on the status, in one atomic step, so a listing
 * that goes live or into checkout at the same moment is never deleted.
 */
const deleteListing = async (auctionId, adminId, { allowLive = false } = {}) => {
  // "Delete bid" on the Edit live listing page may also remove a LIVE auction,
  // bids and all. Never BUY_NOW_RESERVED / PAYMENT_PENDING: a buyer is paying.
  const deletable = allowLive ? [...DELETABLE_STATUSES, AUCTION_STATUS.LIVE] : DELETABLE_STATUSES;

  const auction = await Auction.findById(auctionId).select('status').lean();
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);
  if (!deletable.includes(auction.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_DELETABLE);
  }

  const [paidPayment, paidOrder] = await Promise.all([
    Payment.exists({ auctionId, status: PAYMENT_STATUS.PAID }),
    Order.exists({ auctionId, paidAt: { $ne: null } }),
  ]);
  if (paidPayment || paidOrder) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.HAS_PAYMENT);

  const deleted = await Auction.findOneAndDelete({ _id: auctionId, status: { $in: deletable } });
  if (!deleted) {
    const stillThere = await Auction.exists({ _id: auctionId });
    if (!stillThere) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_DELETABLE);
  }

  // Bidders on a live auction are told it is gone — read before the bids are.
  const bidders =
    deleted.status === AUCTION_STATUS.LIVE ? await Bid.distinct('bidderId', { auctionId: deleted._id }) : [];

  const [bids, orders] = await Promise.all([
    Bid.deleteMany({ auctionId: deleted._id }),
    Order.deleteMany({ auctionId: deleted._id, paidAt: null }),
  ]);

  // Best-effort, as in removePhoto: the listing is already gone, so a storage
  // hiccup must not fail the request. Worst case an object is orphaned.
  await Promise.all(
    (deleted.photos || [])
      .filter((p) => p.publicId)
      .map((p) =>
        uploadService.deleteProfileImage(p.publicId).catch((err) => {
          console.error('[Auction] failed to delete photo object', p.publicId, err.message);
        })
      )
  );

  const label = `${deleted.device?.brand || ''} ${deleted.device?.model || ''}`.trim() || 'a device';
  await Promise.all(
    bidders.map((userId) =>
      notificationService
        .notifyUser(userId, {
          title: 'An auction you bid on was removed',
          body: `${label} was removed and will not be sold.`,
          type: NOTIFICATION_TYPE.AUCTION,
          data: { auctionId: String(deleted._id), outcome: 'DELETED' },
        })
        .catch((err) => {
          console.error('[Auction] delete notification failed', String(userId), err.message);
        })
    )
  );

  console.log(
    '[Auction] listing deleted',
    String(deleted._id),
    'status',
    deleted.status,
    `bids ${bids.deletedCount}, unpaid orders ${orders.deletedCount}`,
    'by admin',
    String(adminId)
  );

  return {
    id: String(deleted._id),
    status: deleted.status,
    bidsDeleted: bids.deletedCount,
    ordersDeleted: orders.deletedCount,
  };
};

/** Edits a draft. Published terms stay frozen, exactly as for a vendor. */
const updateListing = async (auctionId, payload) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (!EDITABLE_STATUSES.includes(auction.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_EDITABLE);
  }

  EDITABLE.forEach((field) => {
    if (payload[field] !== undefined) auction[field] = payload[field];
  });

  // A fetched report is the record of the battery; a typed value only stands in
  // for a missing one.
  if (auction.diagnosisReport) auction.manualBatteryHealthPercent = null;

  await auction.save();

  return auctionService.decorate(auction, { viewerId: auction.sellerId });
};

/**
 * Publishes a Grest listing.
 *
 * Deliberately does NOT go through auctionService.publish: that path charges a
 * listing credit, and Grest billing itself for its own stock is meaningless.
 * Every other rule — photos required, a blocked or stolen IMEI refused, the
 * duration bounds — is shared, because those protect the buyer regardless of
 * who is selling.
 */
const publishListing = async (auctionId) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  return auctionService.publishWithoutCharge(auction);
};

/**
 * Puts an unsold device back up.
 *
 * Clones the listing into a fresh draft rather than reopening the old one: the
 * finished auction is a record of what happened, with its own bids and its own
 * defaulters, and reviving it would rewrite that history. The new draft carries
 * no bids, no winner and no passed bidders — so someone who failed to pay last
 * time is free to bid again, which is the intended behaviour.
 */
const relist = async (auctionId, adminId) => {
  const source = await Auction.findById(auctionId).lean();
  if (!source) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  const relistable = [
    AUCTION_STATUS.ENDED_NO_BIDS,
    AUCTION_STATUS.PAYMENT_EXPIRED,
    AUCTION_STATUS.CANCELLED,
  ];

  if (!relistable.includes(source.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_RELISTABLE, [
      { field: 'status', message: `An auction that is ${source.status} cannot be relisted.` },
    ]);
  }

  const durationMs = source.endAt - source.startAt;
  const startAt = new Date();

  const copy = await Auction.create({
    sellerId: source.sellerId,
    sellerType: source.sellerType,
    status: AUCTION_STATUS.DRAFT,
    device: source.device,
    condition: source.condition,
    conditionNotes: source.conditionNotes,
    diagnosisReport: source.diagnosisReport,
    photos: (source.photos || []).map((p) => ({ url: p.url, publicId: p.publicId })),
    diagnoseSessionId: source.diagnoseSessionId,
    imeiVerificationId: source.imeiVerificationId,
    startPricePaise: source.startPricePaise,
    bidIncrementPaise: source.bidIncrementPaise,
    buyNowPricePaise: source.buyNowPricePaise,
    startAt,
    endAt: new Date(startAt.getTime() + durationMs),
  });

  console.log(
    '[Auction] relisted',
    String(source._id),
    'as',
    String(copy._id),
    'by admin',
    String(adminId)
  );

  return auctionService.decorate(copy, { viewerId: copy.sellerId });
};

/**
 * Re-opens the payment window for the current winner of a PAYMENT_PENDING auction.
 *
 * Used by support when a bidder needs extra time — network issue, bank problem,
 * anything that stopped them paying within the original window. The window is
 * reset to a fresh `paymentWindowHours` from now, exactly as if the auction
 * had just closed.
 *
 * Only works while the auction still has an active winner: once the offer has
 * cascaded or the auction has moved to PAYMENT_EXPIRED, there is nothing to
 * extend.
 */
const reopenPayment = async (auctionId, adminId) => {
  const auction = await Auction.findById(auctionId);
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (auction.status !== AUCTION_STATUS.PAYMENT_PENDING || !auction.winnerId) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NO_PENDING_WINNER);
  }

  const paymentWindow = await settingsService.get(
    auction.buyNowReservation
      ? SETTING_KEYS.AUCTION_BUY_NOW_WINDOW_MINUTES
      : SETTING_KEYS.AUCTION_PAYMENT_WINDOW_HOURS
  );
  const now = new Date();
  const paymentWindowMs = auction.buyNowReservation
    ? paymentWindow * 60 * 1000
    : paymentWindow * 60 * 60 * 1000;
  const newDueAt = new Date(now.getTime() + paymentWindowMs);

  const filter = {
    _id: auctionId,
    status: AUCTION_STATUS.PAYMENT_PENDING,
    winnerId: auction.winnerId,
    buyNowReservation: auction.buyNowReservation ? true : { $ne: true },
  };
  const updated = await Auction.findOneAndUpdate(
    filter,
    { paymentDueAt: newDueAt },
    { new: true }
  );

  if (!updated) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NO_PENDING_WINNER);

  const label = `${updated.device?.brand || ''} ${updated.device?.model || ''}`.trim() || 'your device';

  try {
    await notificationService.notifyUser(updated.winnerId, {
      title: 'Payment window extended',
      body: `Your payment window for ${label} has been extended. You now have ${paymentWindowHours} hours to complete the purchase.`,
      type: NOTIFICATION_TYPE.AUCTION,
      data: {
        auctionId: String(updated._id),
        paymentDueAt: newDueAt.toISOString(),
      },
    });
  } catch (err) {
    console.error('[Auction] reopen-payment notification failed', String(updated.winnerId), err.message);
  }

  console.warn('[Auction] payment window reopened', String(auctionId), 'winner', String(updated.winnerId), 'by admin', String(adminId));

  return auctionService.decorate(updated, {});
};

/**
 * Move a stalled auction on, picking the action from its state:
 *
 *  - PAYMENT_PENDING: the current winner forfeits now and the device is offered
 *    to the next bidder down (or ends PAYMENT_EXPIRED if none). Reuses the
 *    closer's passOfferDown so the next-bidder pricing, notifications and expiry
 *    fallback are identical to the automatic cascade — we only force the window
 *    to lapse so it will act immediately instead of waiting for the sweeper.
 *
 *  - PAYMENT_EXPIRED: the lapsed top bidder gets their window back (status back
 *    to PAYMENT_PENDING, winner restored from the cached top of book, top bid
 *    EXPIRED → WON). Only the clean single-holder shape — the cached top bid is
 *    the one that expired — since a multi-bidder cascade needs each lower bid
 *    reasoned about.
 */
const notifySafely = async (userId, { title, body, auctionId, dueAt }) => {
  if (!userId) return;
  try {
    await notificationService.notifyUser(userId, {
      title,
      body,
      type: NOTIFICATION_TYPE.AUCTION,
      data: { auctionId: String(auctionId), ...(dueAt ? { paymentDueAt: dueAt.toISOString() } : {}) },
    });
  } catch (err) {
    console.error('[Auction] notification failed', String(userId), err.message);
  }
};

const passOrReopen = async (auctionId, adminId, { bidderId = null } = {}) => {
  const auction = await Auction.findById(auctionId).lean();
  if (!auction) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  const now = new Date();

  if (auction.status === AUCTION_STATUS.PAYMENT_PENDING) {
    if (!auction.winnerId) {
      throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NO_PENDING_WINNER);
    }

    const windowHours = await settingsService.get(SETTING_KEYS.AUCTION_PAYMENT_WINDOW_HOURS);

    // Explicit target: the admin picked exactly who to award it to. The chosen
    // bidder pays THEIR OWN highest bid, same rule as the automatic cascade.
    if (bidderId) {
      if (String(bidderId) === String(auction.winnerId)) {
        throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.ALREADY_WINNER);
      }
      const chosen = await Bid.findOne({ auctionId: auction._id, bidderId })
        .sort({ amountPaise: -1, createdAt: 1 })
        .lean();
      if (!chosen) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.BIDDER_NO_BID);

      const dueAt = new Date(now.getTime() + windowHours * 60 * 60 * 1000);
      const failedBidderId = auction.winnerId;
      const claimed = await Auction.findOneAndUpdate(
        { _id: auction._id, status: AUCTION_STATUS.PAYMENT_PENDING, winnerId: auction.winnerId },
        {
          $set: {
            winnerId: chosen.bidderId,
            winningBidId: chosen._id,
            salePricePaise: chosen.amountPaise,
            paymentDueAt: dueAt,
          },
          $addToSet: { passedBidderIds: failedBidderId },
        },
        { new: true }
      );
      if (!claimed) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.CANNOT_PASS);

      if (auction.winningBidId) {
        await Bid.updateOne({ _id: auction.winningBidId }, { status: BID_STATUS.EXPIRED });
      }
      await Bid.updateOne({ _id: chosen._id }, { status: BID_STATUS.WON });

      const rupees = '₹' + (chosen.amountPaise / 100).toLocaleString('en-IN');
      const label = `${claimed.device?.brand || ''} ${claimed.device?.model || ''}`.trim() || 'the device';
      await Promise.all([
        notifySafely(failedBidderId, { title: 'Payment window closed', body: `${label} has been offered to another bidder.`, auctionId: claimed._id }),
        notifySafely(chosen.bidderId, { title: 'The device is yours if you want it', body: `${label} is offered to you at your bid of ${rupees}. Pay within ${windowHours} hours to claim it.`, auctionId: claimed._id, dueAt }),
        notifySafely(claimed.sellerId, { title: 'Buyer changed', body: `${label} has been offered to a different bidder at ${rupees}.`, auctionId: claimed._id }),
      ]);

      console.warn('[Auction] bid awarded to chosen bidder by admin', String(auctionId), '->', String(chosen.bidderId), 'by', String(adminId));
      return { auction: auctionService.decorate(claimed, {}), action: 'AWARDED' };
    }

    const secondChance = await settingsService.get(SETTING_KEYS.AUCTION_SECOND_CHANCE_ENABLED);

    // Force this holder's window to lapse so passOfferDown's own guard fires.
    await Auction.updateOne(
      { _id: auction._id, status: AUCTION_STATUS.PAYMENT_PENDING, winnerId: auction.winnerId },
      { $set: { paymentDueAt: now } }
    );
    const fresh = await Auction.findById(auction._id).lean();
    const result = await auctionCloser.passOfferDown(fresh, {
      now,
      windowHours,
      secondChance: secondChance === true,
    });
    if (!result) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.CANNOT_PASS);

    console.warn('[Auction] bid passed down by admin', String(auctionId), 'by', String(adminId));
    const action =
      result.status === AUCTION_STATUS.PAYMENT_EXPIRED ? 'ENDED_EXPIRED' : 'PASSED_DOWN';
    return { auction: auctionService.decorate(result, {}), action };
  }

  if (auction.status === AUCTION_STATUS.PAYMENT_EXPIRED) {
    if (!auction.currentBidId) {
      throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.CANNOT_PASS);
    }
    const top = await Bid.findById(auction.currentBidId).lean();
    if (!top || top.status !== BID_STATUS.EXPIRED) {
      throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.CANNOT_PASS);
    }

    const windowHours = await settingsService.get(SETTING_KEYS.AUCTION_PAYMENT_WINDOW_HOURS);
    const dueAt = new Date(now.getTime() + windowHours * 60 * 60 * 1000);

    const claimed = await Auction.findOneAndUpdate(
      { _id: auction._id, status: AUCTION_STATUS.PAYMENT_EXPIRED },
      {
        $set: {
          status: AUCTION_STATUS.PAYMENT_PENDING,
          winnerId: auction.currentBidderId,
          winningBidId: auction.currentBidId,
          salePricePaise: auction.currentBidPaise,
          paymentDueAt: dueAt,
        },
        $pull: { passedBidderIds: auction.currentBidderId },
      },
      { new: true }
    );
    if (!claimed) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.CANNOT_PASS);

    await Bid.updateOne({ _id: auction.currentBidId }, { status: BID_STATUS.WON });

    const label = `${claimed.device?.brand || ''} ${claimed.device?.model || ''}`.trim() || 'your device';
    try {
      await notificationService.notifyUser(claimed.winnerId, {
        title: 'You can still pay for this device',
        body: `Your payment window for ${label} has been reopened. Pay within ${windowHours} hours to claim it.`,
        type: NOTIFICATION_TYPE.AUCTION,
        data: { auctionId: String(claimed._id), paymentDueAt: dueAt.toISOString() },
      });
    } catch (err) {
      console.error('[Auction] pass-or-reopen notification failed', String(claimed.winnerId), err.message);
    }

    console.warn('[Auction] expired bidder restored by admin', String(auctionId), 'by', String(adminId));
    return { auction: auctionService.decorate(claimed, {}), action: 'WIN_RESTORED' };
  }

  throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.CANNOT_PASS);
};

/** Dashboard counters for the auctions tab. */
const getStats = async () => {
  const now = new Date();

  const [byStatus, liveEndingSoon, bidsToday, grossSoldPaise] = await Promise.all([
    Auction.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Auction.countDocuments({
      status: AUCTION_STATUS.LIVE,
      endAt: { $gt: now, $lte: new Date(now.getTime() + 60 * 60 * 1000) },
    }),
    Bid.countDocuments({ createdAt: { $gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } }),
    Auction.aggregate([
      { $match: { status: AUCTION_STATUS.SOLD } },
      { $group: { _id: null, total: { $sum: '$currentBidPaise' } } },
    ]),
  ]);

  return {
    byStatus: Object.fromEntries(byStatus.map((row) => [row._id, row.count])),
    liveEndingWithinHour: liveEndingSoon,
    bidsLast24h: bidsToday,
    grossSoldPaise: grossSoldPaise[0]?.total || 0,
    grossSoldInr: (grossSoldPaise[0]?.total || 0) / 100,
  };
};

/**
 * "Rebid" — send an unsold auction back to DRAFT so it can be re-published for a
 * fresh round WITHOUT losing the bidders who already took part. The current
 * round's bids are snapshotted into `bidRounds` (array-in-array) and the live
 * Bid docs are then deleted, so the new round starts from a clean book while the
 * old bidders stay on record. A later close archives the next round the same way.
 *
 * Only for rounds that ended without a completed sale — ENDED_NO_BIDS,
 * PAYMENT_EXPIRED or CANCELLED — and only while no money is attached, so a paid
 * round is never silently discarded. Unlike relist(), this reuses the SAME
 * auction document rather than cloning.
 */
const REBIDDABLE = [
  AUCTION_STATUS.ENDED_NO_BIDS,
  AUCTION_STATUS.PAYMENT_EXPIRED,
  AUCTION_STATUS.CANCELLED,
];

const rebid = async (auctionId, adminId) => {
  const source = await Auction.findById(auctionId);
  if (!source) throw new ApiError(httpStatus.NOT_FOUND, MESSAGES.AUCTION.NOT_FOUND);

  if (!REBIDDABLE.includes(source.status)) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_REBIDDABLE, [
      { field: 'status', message: `An auction that is ${source.status} cannot be re-bid.` },
    ]);
  }

  // Never discard a round that took money. soldAt/paymentId should already be
  // unset in these states. A paid or still-open order, or a payment that
  // captured (even if since refunded), is a hard stop. An abandoned Buy Now —
  // its order CANCELLED unpaid, its payment never captured — is not.
  const [orders, payments] = await Promise.all([
    Order.countDocuments({
      auctionId: source._id,
      $or: [{ paidAt: { $ne: null } }, { fulfilmentStatus: { $ne: FULFILMENT_STATUS.CANCELLED } }],
    }),
    Payment.countDocuments({
      auctionId: source._id,
      status: { $in: [PAYMENT_STATUS.PAID, PAYMENT_STATUS.REFUNDED] },
    }),
  ]);
  if (source.soldAt || source.paymentId || orders > 0 || payments > 0) {
    throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.REBID_HAS_PAYMENTS);
  }

  const now = new Date();
  const bids = await Bid.find({ auctionId: source._id }).sort({ createdAt: -1 }).lean();
  const round = {
    closedAt: source.closedAt || now,
    outcome: source.status,
    winnerId: source.winnerId || null,
    salePricePaise: source.salePricePaise ?? null,
    bids: bids.map((b) => ({
      bidderId: b.bidderId,
      amountPaise: b.amountPaise,
      status: b.status,
      createdAt: b.createdAt,
    })),
  };

  // Atomic flip, gated on the status we read — refuses if it changed under us.
  // Cache/won fields are reset to their fresh-draft null values (not unset) so a
  // decorated draft never carries undefined bid data.
  const updated = await Auction.findOneAndUpdate(
    { _id: source._id, status: source.status },
    {
      $push: { bidRounds: round },
      $set: {
        status: AUCTION_STATUS.DRAFT,
        bidCount: 0,
        passedBidderIds: [],
        buyNowReservation: false,
        winnerId: null,
        winningBidId: null,
        salePricePaise: null,
        closedAt: null,
        paymentDueAt: null,
        soldAt: null,
        paymentId: null,
        currentBidId: null,
        currentBidderId: null,
        currentBidPaise: null,
      },
    },
    { new: true }
  );
  if (!updated) throw new ApiError(httpStatus.CONFLICT, MESSAGES.AUCTION.NOT_REBIDDABLE);

  // The live bids are now archived in bidRounds; clear them for the new round.
  await Bid.deleteMany({ auctionId: source._id });

  console.warn(
    '[Auction] rebid -> draft',
    String(source._id),
    'archived',
    bids.length,
    'bid(s) by admin',
    String(adminId)
  );

  return auctionService.decorate(updated, {});
};

module.exports = {
  deleteListing,
  listReservedBuyNow,
  DELETABLE_STATUSES,
  getPlatformSeller,
  lookupImei,
  toDiagnosisReport,
  createListing,
  addPhotos,
  getPresignedUrl,
  confirmS3Photo,
  removePhoto,
  updateListing,
  publishListing,
  relist,
  rebid,
  reopenPayment,
  passOrReopen,
  listAuctions,
  getAuction,
  getBids,
  takeDown,
  getStats,
  // Re-exported so the controller can shape a bid list the same way the
  // customer-facing history does when it needs to.
  minNextBidPaise: bidService.minNextBidPaise,
};
