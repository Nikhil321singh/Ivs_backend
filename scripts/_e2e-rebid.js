/* Full-stack test of the rebid endpoint against a TEST-DB backend on :9100.
   Requires: that backend running, admin@grest.in seeded, states seeded.
   Run: node scripts/_e2e-rebid.js */
const assert = require('assert');
const BASE = `${process.env.ADMIN_BASE || 'http://localhost:9100'}/api/v1/admin`;

const j = async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) });

(async () => {
  const login = await j(await fetch(`${BASE}/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@grest.in', password: 'TestAdmin@12345' }),
  }));
  const token = login.body?.data?.token;
  assert(token, `login failed (${login.status}): ${JSON.stringify(login.body).slice(0, 200)}`);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const list = await j(await fetch(`${BASE}/auctions?status=PAYMENT_EXPIRED&limit=50`, { headers: H }));
  const items = list.body?.data?.items || list.body?.data?.auctions || [];
  const target = items.find((a) => String(a.device?.imei || '').startsWith('900900000'));
  assert(target, `no seeded PAYMENT_EXPIRED auction (${list.status}): ${JSON.stringify(list.body?.data).slice(0, 200)}`);
  const id = target.id || target._id;

  const re = await j(await fetch(`${BASE}/auctions/${id}/rebid`, { method: 'POST', headers: H }));
  console.log(`POST rebid -> ${re.status} "${re.body.message}"`);
  assert.strictEqual(re.status, 200, `expected 200, got ${re.status}: ${JSON.stringify(re.body).slice(0, 200)}`);

  const det = await j(await fetch(`${BASE}/auctions/${id}`, { headers: H }));
  const a = det.body?.data?.auction;
  console.log(`GET detail -> status=${a?.status} bidRounds=${(a?.bidRounds || []).length} round0.bids=${a?.bidRounds?.[0]?.bids?.length}`);
  assert.strictEqual(a.status, 'DRAFT', 'auction should be DRAFT');
  assert((a.bidRounds || []).length >= 1, 'a round should be archived');
  assert(a.bidRounds[0].bids[0]?.bidderId, 'archived bid should carry a bidder');

  // Guard: re-bidding a non-rebiddable (now DRAFT) auction is refused.
  const again = await j(await fetch(`${BASE}/auctions/${id}/rebid`, { method: 'POST', headers: H }));
  console.log(`POST rebid on DRAFT -> ${again.status} "${again.body.message}"`);
  assert.strictEqual(again.status, 409, 'rebidding a DRAFT must 409');

  console.log('\nE2E PASS: auth -> route -> controller -> service -> response all wired');
})().catch((e) => { console.error('E2E FAIL:', e.message); process.exit(1); });
