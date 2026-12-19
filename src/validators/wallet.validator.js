const { body } = require('express-validator');

const topupOrderValidator = [
  body('amount')
    .notEmpty()
    .withMessage('Amount is required.')
    .bail()
    .isInt({ min: 1 })
    .withMessage('Amount must be a positive whole number (in ₹).')
    .toInt(),
];

const verifyPaymentValidator = [
  body('orderId').trim().notEmpty().withMessage('orderId is required.'),
  body('paymentId').trim().notEmpty().withMessage('paymentId is required.'),
  body('signature').trim().notEmpty().withMessage('signature is required.'),
];

// The StoreKit 2 signed transaction (JWS). Not .trim()'d — a JWS is three
// base64url segments joined by dots and carries no surrounding whitespace, and
// trimming would be the wrong fix if it ever did.
const verifyAppleTopupValidator = [
  body('signedTransaction')
    .notEmpty()
    .withMessage('signedTransaction is required.')
    .bail()
    .isString()
    .withMessage('signedTransaction must be a string.'),
];

module.exports = { topupOrderValidator, verifyPaymentValidator, verifyAppleTopupValidator };
