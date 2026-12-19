const successResponse = (res, statusCode, message, data = {}) =>
  res.status(statusCode).json({
    success: true,
    message,
    data,
  });

const errorResponse = (res, statusCode, message, errors = [], code = null) =>
  res.status(statusCode).json({
    success: false,
    message,
    errors,
    // Only present when the error carries a machine-readable code (see
    // ApiError) — kept out of the envelope otherwise so existing responses
    // are unchanged.
    ...(code ? { code } : {}),
  });

module.exports = { successResponse, errorResponse };
