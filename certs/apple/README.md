# Apple root certificates

`appleProvider.js` verifies the StoreKit 2 / App Store Server Notification JWS
certificate chain against Apple's root certificates. Place the DER-encoded
`.cer` files here (the default `APPLE_ROOT_CERT_DIR`):

- `AppleRootCA-G3.cer`
- `AppleRootCA-G2.cer`

Download them from Apple's PKI page: <https://www.apple.com/certificateauthority/>

- Apple Root CA - G3 Root → `AppleRootCA-G3.cer`
- Apple Root CA - G2 Root → `AppleRootCA-G2.cer`

Both are shipped because a transaction's chain may root at either. They are
public certificates (not secrets), but they are kept out of the repo so the
build does not bundle binaries — fetch them during deployment, e.g.:

```sh
mkdir -p certs/apple
curl -o certs/apple/AppleRootCA-G3.cer https://www.apple.com/appleca/AppleRootCA-G3.cer
curl -o certs/apple/AppleRootCA-G2.cer https://www.apple.com/certificateauthority/AppleRootCA-G2.cer
```

Until both files are present, `appleProvider.isConfigured()` reports false and
the Apple top-up endpoints return `NOT_CONFIGURED` — the server still boots.
