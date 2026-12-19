class ApiError extends Error {
  // `code` is an optional machine-readable string (e.g. CART_TOO_MANY) for a
  // client that needs to branch on the specific failure rather than parse the
  // human-readable message. Most callers leave it null.
  constructor(statusCode, message, errors = [], code = null) {
    super(message);
    this.statusCode = statusCode;
    this.errors = errors;
    this.code = code;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

module.exports = ApiError;
