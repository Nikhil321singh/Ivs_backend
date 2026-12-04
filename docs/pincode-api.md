# Pincode Lookup API

Simple unauthenticated API to fetch the **state/UT, district and division** for any valid Indian pincode.

---

## Endpoint

```
GET /api/v1/pincode/{pincode}
```

No authentication required.

---

## Request

| Parameter | Type | Required | Description |
|---|---|---|---|
| `pincode` | path param | Yes | 6-digit Indian pincode |

**Example:**
```
GET /api/v1/pincode/110001
```

---

## Response

**Success `200`**
```json
{
  "success": true,
  "message": "Pincode details fetched successfully.",
  "data": {
    "pincode": "110001",
    "state": "Delhi",
    "district": "Central Delhi",
    "division": "Delhi",
    "country": "India"
  }
}
```

---

## Error Codes

| Status | Message | Reason |
|---|---|---|
| `404` | No state found for this pincode. Please check and try again. | Pincode does not exist |
| `503` | Pincode lookup service is unavailable. Please try again. | Upstream postal API is down |

---

## Notes

- Data is sourced from the **India Post** public API (`api.postalpincode.in`)
- Works for all Indian states and Union Territories
- No API key or login needed — open to all apps
- Swagger: `http://localhost:5000/api-docs` → **Pincode** tag
