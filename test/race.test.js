// Run against a live server with EVAL_MODE=true and an empty Redis.
const test = require('node:test');
const assert = require('node:assert');
const { api, pay, readyOrder } = require('../scripts/client');
const near = { lat: 28.6, lng: 77.2 };
let a;

test('setup', async () => {
  a = (await api('POST', '/api/eval/actors', { body: { riders: 3, restaurants: 1, customers: 1, near, rider_capacity: 1 } })).body;
  for (const r of a.riders) await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: near });
});

test('idempotent create, illegal transition, forged and replayed webhook', async () => {
  const req = { token: a.customers[0].token, headers: { 'idempotency-key': 'k' + Date.now() }, body: { restaurant_id: a.restaurants[0].id, total: 99 } };
  const [x, y] = await Promise.all([api('POST', '/api/orders', req), api('POST', '/api/orders', req)]);
  assert.equal(x.body.id, y.body.id);
  const set = (status) => api('POST', `/api/orders/${x.body.id}/status`, { token: a.restaurants[0].token, body: { status } });
  assert.equal((await set('ACCEPTED')).status, 409); // unpaid
  assert.equal((await set('DELIVERED')).status, 409); // skips states
  assert.equal((await pay(x.body.id, 99, { secret: 'wrong' })).status, 401);
  assert.equal((await pay(x.body.id, 99, { eventId: 'e' + x.body.id })).body.duplicate, false);
  assert.equal((await pay(x.body.id, 99, { eventId: 'e' + x.body.id })).body.duplicate, true);
});

test('5 parallel orders, 3 riders of capacity 1: 3 offers, one per order, accept once', async () => {
  await Promise.all(Array.from({ length: 5 }, () => readyOrder(a.customers[0], a.restaurants[0], near)));
  await new Promise((r) => setTimeout(r, 1000));
  const offers = [];
  for (const r of a.riders) {
    const { body } = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
    assert.ok(body.offers.length <= 1);
    offers.push(...body.offers.map((o) => ({ ...o, rider: r })));
  }
  assert.equal(offers.length, 3);
  assert.equal(new Set(offers.map((o) => o.order_id)).size, 3);
  const o = offers[0];
  const hit = () => api('POST', `/api/riders/${o.rider.id}/offers/${o.offer_id}/accept`, { token: o.rider.token });
  const both = await Promise.all([hit(), hit()]);
  assert.ok(both.every((r) => r.status === 200)); // retry is safe
  const other = a.riders.find((r) => r.id !== o.rider.id);
  const steal = await api('POST', `/api/riders/${other.id}/offers/${o.offer_id}/accept`, { token: other.token });
  assert.equal(steal.status, 409);
});
