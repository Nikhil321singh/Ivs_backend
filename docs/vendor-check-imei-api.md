# IMEI Check API

Verify an IMEI against the national CEIR blocklist (blocked / stolen status) before you buy, sell, or accept a device.

---

## 1. Authentication

Every request must carry your API key in the **`X-Api-Key`** header. There is no login call — the key authenticates each request on its own.

```
X-Api-Key: <your-api-key>
```

Keep the key secret and server-side. If you need a key or a replacement, contact us.

**Base URL**

```
https://<your-host>/api/v1
```

---

## 2. Check an IMEI

```
POST /api/v1/wrapper/check-imei
```

**Headers**

| Header | Value |
|---|---|
| `X-Api-Key` | `<your-api-key>` |
| `Content-Type` | `application/json` |

**Body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `imei1` | string | Yes | The 15-digit IMEI to check. |
| `imei2` | string | No | Second IMEI, for dual-SIM devices. |

```json
{
  "imei1": "123456789012345",
  "imei2": "123456789012346"
}
```

**Example**

```bash
curl -X POST https://<your-host>/api/v1/wrapper/check-imei \
  -H "X-Api-Key: <your-api-key>" \
  -H "Content-Type: application/json" \
  -d '{ "imei1": "123456789012345" }'
```

---

## 3. Success response — `200 OK`

```json
{
  "success": true,
  "message": "IMEI verification completed.",
  "data": {
    "upstreamAnswered": true,
    "imei1Status": "CLEAN",
    "imei2Status": null,
    "allowTransaction": true,
    "referenceId": "IVS-20261118-abc123",
    "verifiedAt": "2026-11-18T05:30:00.000Z",
    "message": "IMEI is clean.",
    "imei1RawStatus": "0",
    "imei2RawStatus": null,
    "licencesRemaining": 149
  }
}
```

**Response fields**

| Field | Meaning |
|---|---|
| `upstreamAnswered` | `true` if CEIR actually processed the lookup. A licence is consumed **only** when this is `true`. |
| `imei1Status` | Status of `imei1` — see the status table below. |
| `imei2Status` | Status of `imei2`, or `null` if not supplied. |
| `allowTransaction` | `true` only when **every** supplied IMEI is `CLEAN`. This is the single flag to gate your transaction on. |
| `referenceId` | Unique id for this lookup — quote it in any support query. |
| `verifiedAt` | UTC timestamp of the check. |
| `message` | Human-readable summary of the result. |
| `imei1RawStatus` / `imei2RawStatus` | Raw status code returned by CEIR, for your records. |
| `licencesRemaining` | Licences left on your account after this call. |

**Status values**

| Status | Meaning | Safe to transact? |
|---|---|---|
| `CLEAN` | Not on any blocklist. | ✅ Yes |
| `BLOCKED` | Reported blocked in CEIR. | ❌ No |
| `STOLEN` | Reported stolen in CEIR. | ❌ No |
| `UNKNOWN` | Not found in the CEIR database (still a billed lookup). | ⚠️ Your decision |
| `ERROR` | CEIR could not be reached. `upstreamAnswered` is `false` and you are **not** charged. | Retry later |

> Always decide on `allowTransaction`. Do not infer "clean" from the HTTP 200 alone — a `200` is returned for `BLOCKED`, `STOLEN`, and `UNKNOWN` too.

---

## 4. Billing

- **1 licence per lookup** that CEIR processes (`upstreamAnswered: true`) — regardless of whether the result is `CLEAN`, `BLOCKED`, `STOLEN`, or `UNKNOWN`.
- You are **not** charged when CEIR is unreachable (`upstreamAnswered: false`, status `ERROR`).
- A dual-IMEI request (`imei1` + `imei2`) is a single lookup = **1 licence**.
- `licencesRemaining` in every response tells you how many are left.

---

## 5. Errors

Errors use this shape:

```json
{ "success": false, "message": "<reason>", "errors": [] }
```

| HTTP | When | What to do |
|---|---|---|
| `401` | API key missing or not recognised. | Check the `X-Api-Key` header. |
| `403` | Your account is deactivated. | Contact us. |
| `402` | No licences remaining. | Top up your licences before checking again. |

A device that is blocked or stolen is **not** an error — it returns `200` with the status in the body.

---

## 6. Integration checklist

1. Send `imei1` (and `imei2` for dual-SIM) with your `X-Api-Key`.
2. On `200`, read **`allowTransaction`** to decide whether to proceed.
3. Store `referenceId` with your transaction record.
4. Watch `licencesRemaining`; top up before it reaches `0`.
5. On `402`, pause checks and buy more licences.
