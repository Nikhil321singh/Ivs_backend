// The Apple verifier is mocked so nothing reaches Apple. The mock understands
// the plain-JSON "signed" strings produced by test/helpers/apple.js: it parses
// them and hands back the embedded payload + environment. A string that does
// not parse stands in for a forged / unverifiable JWS. Keep the factory
// self-contained — jest hoists it above the imports, so it may not close over
// anything but `mock`-prefixed names.
jest.mock('../src/services/providers/appleProvider', () => ({
  isConfigured: jest.fn(() => true),
  verifyTransaction: jest.fn(async (signedTransaction) => {
    const decoded = JSON.parse(signedTransaction); // throws → treated as a bad JWS
    return { payload: decoded.payload, environment: decoded.environment || 'Production' };
  }),
  decodeTransaction: jest.fn(async (signedTransactionInfo) => JSON.parse(signedTransactionInfo).payload),
  verifyNotification: jest.fn(async (signedPayload) => {
    const decoded = JSON.parse(signedPayload);
    return { payload: decoded.payload, environment: decoded.environment || 'Production' };
  }),
}));

const { app, request, createUser, asUser, balanceOf } = require('./helpers/factory');
const { PRODUCTS, uniqueTxnId, signedTransaction, signedNotification } = require('./helpers/apple');
const Payment = require('../src/models/Payment.model');
const walletService = require('../src/services/wallet.service');

const verify = (token, signedTx) =>
  asUser(token).post('/api/v1/wallet/topup/apple/verify').send({ signedTransaction: signedTx });

const webhook = (signedPayload) =>
  request(app).post('/api/v1/wallet/webhook/apple').send({ signedPayload });

// Indexes (including the partial unique index on appleTransactionId that the
// parallel-request spec depends on) are built in the background by default;
// wait for them before the specs run so the race test is deterministic.
beforeAll(async () => {
  await Payment.init();
});

describe('apple IAP top-up', () => {
  it('credits the mapped tokens on the first verification', async () => {
    const { user, token } = await createUser();
    const res = await verify(token, signedTransaction({ productId: PRODUCTS.TOKENS_100 }));

    expect(res.status).toBe(200);
    expect(res.body.data.tokens).toBe(100);
    expect(res.body.data.balance).toBe(100);
    expect(res.body.data.transactionId).toBeDefined();
    expect(await balanceOf(user._id)).toBe(100);
  });

  it('credits 25 tokens for the ₹25 pack and records ₹25 paid', async () => {
    const { user, token } = await createUser();
    const transactionId = uniqueTxnId();
    const res = await verify(
      token,
      signedTransaction({ transactionId, productId: PRODUCTS.TOKENS_25, price: 25000 })
    );

    expect(res.status).toBe(200);
    expect(res.body.data.tokens).toBe(25);
    expect(await balanceOf(user._id)).toBe(25);

    const payment = await Payment.findOne({ appleTransactionId: transactionId });
    expect(payment.amountPaise).toBe(2500);
  });

  it('credits even in SUBSCRIPTION billing mode (Apple has already charged)', async () => {
    // No billingMode override: it ships as SUBSCRIPTION, under which Razorpay
    // top-ups are refused. Apple must still credit — the charge already happened.
    const { user, token } = await createUser();
    const res = await verify(token, signedTransaction({ productId: PRODUCTS.TOKENS_50 }));

    expect(res.status).toBe(200);
    expect(await balanceOf(user._id)).toBe(50);
  });

  it('is idempotent for a replay by the same user — credits once', async () => {
    const { user, token } = await createUser();
    const tx = signedTransaction({ transactionId: uniqueTxnId(), productId: PRODUCTS.TOKENS_20 });

    const first = await verify(token, tx);
    const second = await verify(token, tx);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.data.balance).toBe(20);
    expect(await balanceOf(user._id)).toBe(20);
  });

  it('rejects the same transaction submitted by a different user with 409', async () => {
    const { token: tokenA } = await createUser();
    const { user: userB, token: tokenB } = await createUser();
    const tx = signedTransaction({ transactionId: uniqueTxnId(), productId: PRODUCTS.TOKENS_20 });

    expect((await verify(tokenA, tx)).status).toBe(200);

    const res = await verify(tokenB, tx);
    expect(res.status).toBe(409);
    expect(await balanceOf(userB._id)).toBe(0);
  });

  it('rejects an unknown product with 400', async () => {
    const { user, token } = await createUser();
    const res = await verify(token, signedTransaction({ productId: 'com.grest.grestpartners.tokens.999' }));

    expect(res.status).toBe(400);
    expect(await balanceOf(user._id)).toBe(0);
  });

  it('rejects a forged / unverifiable JWS with 400', async () => {
    const { user, token } = await createUser();
    const res = await verify(token, 'not-a-valid-jws');

    expect(res.status).toBe(400);
    expect(await balanceOf(user._id)).toBe(0);
  });

  it('rejects a revoked transaction with 400', async () => {
    const { user, token } = await createUser();
    const res = await verify(
      token,
      signedTransaction({ productId: PRODUCTS.TOKENS_20, revocationDate: Date.now() })
    );

    expect(res.status).toBe(400);
    expect(await balanceOf(user._id)).toBe(0);
  });

  it('credits once under two parallel identical requests', async () => {
    const { user, token } = await createUser();
    const tx = signedTransaction({ transactionId: uniqueTxnId(), productId: PRODUCTS.TOKENS_100 });

    const [a, b] = await Promise.all([verify(token, tx), verify(token, tx)]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await balanceOf(user._id)).toBe(100);
    // Exactly one Payment row exists for the transaction.
    expect(await Payment.countDocuments({ provider: 'APPLE' })).toBe(1);
  });

  it('accepts a Sandbox transaction (production → sandbox fallback) and records the environment', async () => {
    const { user, token } = await createUser();
    const transactionId = uniqueTxnId();
    const res = await verify(
      token,
      signedTransaction({ transactionId, productId: PRODUCTS.TOKENS_50, environment: 'Sandbox' })
    );

    expect(res.status).toBe(200);
    expect(await balanceOf(user._id)).toBe(50);

    const payment = await Payment.findOne({ appleTransactionId: transactionId });
    expect(payment.appleEnvironment).toBe('Sandbox');
  });
});

describe('apple IAP refund webhook', () => {
  it('debits the tokens once on a REFUND, and is a no-op on replay', async () => {
    const { user, token } = await createUser();
    const transactionId = uniqueTxnId();
    await verify(token, signedTransaction({ transactionId, productId: PRODUCTS.TOKENS_100 }));
    expect(await balanceOf(user._id)).toBe(100);

    const notification = signedNotification({ transactionId, productId: PRODUCTS.TOKENS_100 });

    const first = await webhook(notification);
    expect(first.status).toBe(200);
    expect(await balanceOf(user._id)).toBe(0);

    // Apple retries; a replay must not debit again (and must still answer 200).
    const second = await webhook(notification);
    expect(second.status).toBe(200);
    expect(await balanceOf(user._id)).toBe(0);

    const payment = await Payment.findOne({ appleTransactionId: transactionId });
    expect(payment.status).toBe('REFUNDED');
  });

  it('partially debits (never negative) when the tokens were already spent', async () => {
    const { user, token } = await createUser();
    const transactionId = uniqueTxnId();
    await verify(token, signedTransaction({ transactionId, productId: PRODUCTS.TOKENS_100 }));

    // User spends 70 of the 100 before the refund lands — only 30 remain.
    await walletService.debit(user._id, 70, { reason: 'FEATURE_CHARGE' });
    expect(await balanceOf(user._id)).toBe(30);

    const res = await webhook(signedNotification({ transactionId, productId: PRODUCTS.TOKENS_100 }));

    expect(res.status).toBe(200);
    expect(await balanceOf(user._id)).toBe(0); // clawed back 30, not 100 — no negative balance
  });

  it('ignores a non-refund notification and returns 200', async () => {
    const res = await webhook(signedNotification({ notificationType: 'DID_RENEW' }));
    expect(res.status).toBe(200);
    expect(res.body.data.handled).toBe(false);
  });

  it('returns 400 for an invalid signature', async () => {
    const res = await webhook('not-a-valid-jws');
    expect(res.status).toBe(400);
  });
});
