// Unit test for appleProvider's production → sandbox fallback. The Apple
// library is mocked at the SignedDataVerifier level: the fake verifier only
// accepts a JWS whose embedded `environment` equals the one it was constructed
// for, exactly like the real library (which throws INVALID_ENVIRONMENT
// otherwise). So a Sandbox transaction is rejected by the Production verifier
// and accepted by the Sandbox one — which is what the fallback has to handle.
jest.mock('@apple/app-store-server-library', () => {
  const Environment = {
    SANDBOX: 'Sandbox',
    PRODUCTION: 'Production',
    XCODE: 'Xcode',
    LOCAL_TESTING: 'LocalTesting',
  };
  const NotificationTypeV2 = { REFUND: 'REFUND' };
  class VerificationException extends Error {}

  class SignedDataVerifier {
    constructor(certs, onlineChecks, environment) {
      this.environment = environment;
    }

    async verifyAndDecodeTransaction(jws) {
      const decoded = JSON.parse(jws);
      if (decoded.environment !== this.environment) {
        throw new VerificationException('INVALID_ENVIRONMENT');
      }
      return decoded.payload;
    }

    async verifyAndDecodeNotification(jws) {
      const decoded = JSON.parse(jws);
      if (decoded.environment !== this.environment) {
        throw new VerificationException('INVALID_ENVIRONMENT');
      }
      return decoded.payload;
    }
  }

  return { Environment, NotificationTypeV2, SignedDataVerifier, VerificationException };
});

const appleProvider = require('../src/services/providers/appleProvider');

const jws = (environment, payload = { transactionId: 't1' }) =>
  JSON.stringify({ environment, payload });

describe('appleProvider environment fallback', () => {
  it('verifies a Production transaction with the production verifier', async () => {
    const { payload, environment } = await appleProvider.verifyTransaction(jws('Production'));
    expect(environment).toBe('Production');
    expect(payload.transactionId).toBe('t1');
  });

  it('falls back to the sandbox verifier for a Sandbox transaction', async () => {
    const { environment } = await appleProvider.verifyTransaction(jws('Sandbox'));
    expect(environment).toBe('Sandbox');
  });

  it('throws when neither environment can verify it', async () => {
    await expect(appleProvider.verifyTransaction(jws('Xcode'))).rejects.toThrow();
  });

  it('applies the same fallback to notifications', async () => {
    const { environment } = await appleProvider.verifyNotification(
      jws('Sandbox', { notificationType: 'REFUND' })
    );
    expect(environment).toBe('Sandbox');
  });
});
