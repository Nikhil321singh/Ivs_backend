# PayU Wrapper API

A thin, **stateless** wrapper that lets our retail POS open a PayU payment and
check its status **without ever holding the PayU merchant key or salt**. The
wrapper signs every request and verifies every PayU response on the server; the
POS only sees invoice details and the outcome. **Nothing about a transaction is
stored on our side** — the POS owns the `txnid` and reconciles against it.

---

## How it works (the flow)

```
1. POS   --POST /payu/initiate (X-Payu-Key)-->  wrapper   --> returns signed form params
2. POS   submits that form in a browser      -->  PayU     --> customer pays on PayU
3. PayU  --POST result------------------------>  /payu/callback --> wrapper verifies the
         hash, then 303-redirects the browser to the POS returnUrl with the outcome
4. POS   --POST /payu/verify (X-Payu-Key)---->  wrapper   --> authoritative paid/failed status
```

> **Important:** The browser redirect in step 3 is for UX only and can be lost
> (closed tab, dropped network). **`/payu/verify` (step 4) is the source of
> truth** the POS must use to mark an invoice paid.

Classic PayU is a **form POST**, not a link — "opening the checkout" means
submitting the signed params to PayU. The wrapper gives you those params (or a
ready-to-open HTML page via `mode: "html"`).

---

## Authentication

All POS-facing endpoints require a single standalone shared secret in a header:

```
X-Payu-Key: <PAYU_WRAPPER_KEY>
```

This key is generated **once**, held only by this server and the POS. It is
**not** a user login and **not** tied to any vendor account. Missing or wrong
key → `401`.

`/payu/callback` is the only endpoint without this header — because **PayU**
calls it, not the POS, and PayU can't present our secret. That endpoint is
instead authenticated by PayU's own response hash (verified with our salt).

---

## Base URL

| Environment | Base URL |
|---|---|
| Production | `https://business.grest.in/api/v1/wrapper/payu` |
| Local dev  | `http://localhost:5000/api/v1/wrapper/payu` |

---

## 1. Create a checkout — `POST /payu/initiate`

Returns the signed data the POS submits to PayU to open the gateway.

**Headers**

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-Payu-Key` | the shared wrapper key |

**Body**

| Field | Type | Required | Description |
|---|---|---|---|
| `txnid` | string | Yes | Your unique transaction id. You own it and reconcile against it. Must be unique per attempt. |
| `amount` | number | Yes | Amount in INR (e.g. `1499` or `1499.00`). |
| `productinfo` | string | Yes | Free text, e.g. the invoice number. |
| `firstname` | string | Yes | Customer first name. |
| `email` | string | Yes | Customer email. |
| `phone` | string | No | Customer phone. |
| `returnUrl` | string | Yes | Where the wrapper redirects the browser after verifying PayU's result. Carried through PayU untouched; never stored. |
| `udf2`–`udf5` | string | No | Optional caller data. (`udf1` is reserved for `returnUrl`.) |
| `mode` | string | No | `"json"` (default) returns params; `"html"` returns a self-submitting page. |

**Example request**
```bash
curl -X POST https://business.grest.in/api/v1/wrapper/payu/initiate \
  -H 'Content-Type: application/json' \
  -H 'X-Payu-Key: <PAYU_WRAPPER_KEY>' \
  -d '{
    "txnid": "INV-20412",
    "amount": 1499,
    "productinfo": "Invoice INV-20412",
    "firstname": "Ramesh",
    "email": "ramesh@example.com",
    "phone": "9876543210",
    "returnUrl": "https://pos.grest.in/payu/return"
  }'
```

**Success `201`**
```json
{
  "success": true,
  "message": "PayU checkout created.",
  "data": {
    "paymentUrl": "https://secure.payu.in/_payment",
    "method": "POST",
    "params": {
      "key": "WO3jyd",
      "txnid": "INV-20412",
      "amount": "1499.00",
      "productinfo": "Invoice INV-20412",
      "firstname": "Ramesh",
      "email": "ramesh@example.com",
      "phone": "9876543210",
      "surl": "https://business.grest.in/api/v1/wrapper/payu/callback",
      "furl": "https://business.grest.in/api/v1/wrapper/payu/callback",
      "udf1": "<base64 of returnUrl>",
      "udf2": "", "udf3": "", "udf4": "", "udf5": "",
      "hash": "<sha512 signature>"
    }
  }
}
```

**How the POS opens the gateway**

Build a hidden form from `data.params`, set `action` to `data.paymentUrl`,
method `POST`, and submit it:

```html
<form method="post" action="https://secure.payu.in/_payment">
  <input type="hidden" name="key"         value="...">
  <input type="hidden" name="txnid"       value="...">
  <input type="hidden" name="amount"      value="...">
  <input type="hidden" name="productinfo" value="...">
  <input type="hidden" name="firstname"   value="...">
  <input type="hidden" name="email"       value="...">
  <input type="hidden" name="phone"       value="...">
  <input type="hidden" name="surl"        value="...">
  <input type="hidden" name="furl"        value="...">
  <input type="hidden" name="udf1"        value="...">
  <input type="hidden" name="hash"        value="...">
  <!-- include every field exactly as returned -->
</form>
<script>document.forms[0].submit();</script>
```

Or just call with `"mode": "html"` and open the returned HTML directly — it
auto-submits for you.

---

## 2. PayU callback — `POST /payu/callback`

**Called by PayU, not the POS.** PayU posts the transaction result here
(`surl`/`furl`). The wrapper verifies PayU's response hash (using the salt the
POS never sees), then **303-redirects** the browser to the `returnUrl` from step
1 with the outcome appended:

```
https://pos.grest.in/payu/return?status=success&txnid=INV-20412&mihpayid=31543820024
```

- `status` is `success` / `failure` from PayU, or **`tampered`** if the hash
  does not verify (i.e. the payload is not genuinely from PayU).
- **Do not treat this redirect as proof of payment** — always confirm with
  `/payu/verify`.

No request body or headers for the POS to build; this is purely between PayU and
the wrapper. The POS only needs to serve its `returnUrl` page.

---

## 3. Get status — `POST /payu/verify`

The **authoritative** check. Calls PayU server-to-server and returns the real
status, independent of whether the browser redirect arrived.

**Headers:** same as `/payu/initiate` (`X-Payu-Key` required).

**Body**

| Field | Type | Required | Description |
|---|---|---|---|
| `txnid` | string | Yes | The same txnid used in `/payu/initiate`. |

**Example request**
```bash
curl -X POST https://business.grest.in/api/v1/wrapper/payu/verify \
  -H 'Content-Type: application/json' \
  -H 'X-Payu-Key: <PAYU_WRAPPER_KEY>' \
  -d '{"txnid": "INV-20412"}'
```

**Success `200` — paid**
```json
{
  "success": true,
  "message": "PayU transaction status fetched.",
  "data": {
    "txnid": "INV-20412",
    "found": true,
    "status": "success",
    "transaction": {
      "mihpayid": "31543820024",
      "status": "success",
      "unmappedstatus": "captured",
      "amt": "1499.00",
      "mode": "CC",
      "bank_ref_num": "959253912460719400",
      "error_code": "E000",
      "error_Message": "NO ERROR"
    }
  }
}
```

**Success `200` — not paid / unknown txnid**
```json
{
  "success": true,
  "message": "PayU transaction status fetched.",
  "data": { "txnid": "INV-20412", "found": false, "status": null, "transaction": null }
}
```

**Interpreting `status`:**

| `status` | Meaning | POS action |
|---|---|---|
| `success` | Payment captured | Mark invoice paid |
| `failure` | Payment failed | Show failed, allow retry |
| `pending` / `in progress` | Not final yet | Poll again shortly |
| `null` (`found: false`) | PayU has no record yet | Customer hasn't paid / reached PayU |

> The POS should poll `/payu/verify` (e.g. after the browser returns, and/or a
> few times on a short interval) until it sees a terminal `success`/`failure`.

---

## Error responses

All errors follow the standard envelope:
```json
{ "success": false, "message": "<reason>", "errors": [] }
```

| Status | When |
|---|---|
| `400` | Missing/invalid fields, bad amount, or missing/invalid `returnUrl` / `txnid` |
| `401` | Missing or wrong `X-Payu-Key` |
| `403` | `returnUrl` host not in the allow-list (if `PAYU_RETURN_HOSTS` is configured) |
| `500` | PayU not configured on the server |
| `502` | PayU could not be reached during verify |

---

## Server configuration (ops only)

These live in the server `.env` — the POS never needs them:

| Variable | Purpose |
|---|---|
| `PAYU_MERCHANT_KEY` | PayU merchant key (from the PayU dashboard) |
| `PAYU_MERCHANT_SALT` | PayU merchant salt — **secret**, never exposed to the POS |
| `PAYU_MODE` | `test` (`test.payu.in`) or `production` (`secure.payu.in`) |
| `PAYU_WRAPPER_KEY` | The shared key the POS sends as `X-Payu-Key` |
| `PAYU_CALLBACK_URL` | Optional override; defaults to `{API_BASE_URL}/api/v1/wrapper/payu/callback` |
| `PAYU_RETURN_HOSTS` | Optional comma-separated allow-list of hosts a `returnUrl` may point at |

**Going live:** set `PAYU_MODE=production`, use live merchant key/salt, ensure
the callback URL is publicly reachable, and whitelist it on the PayU dashboard.

---

## Security notes

- The PayU **merchant key/salt stay on the server** — the POS can never leak
  them because it never receives them.
- The POS is authenticated by a **single standalone key** (`X-Payu-Key`), easy
  to rotate by changing one server value.
- The callback is safe without an API key because it is authenticated by PayU's
  **response hash**; a forged callback is reported as `status=tampered` and is
  never treated as a payment.
- **Nothing is stored** by the wrapper — no transaction records, no card data.
  The POS is the system of record.
