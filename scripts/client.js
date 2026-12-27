const crypto = require('crypto');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function pay(orderId, amount, { eventId = crypto.randomUUID(), secret = SECRET } = {}) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });
}

async function readyOrder(customer, restaurant, near) {
  const { body: order } = await api('POST', '/api/orders', {
    token: customer.token, headers: { 'idempotency-key': crypto.randomUUID() },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Meal', qty: 1, price: 150 }], drop: near },
  });
  await pay(order.id, order.total);
  for (const status of ['ACCEPTED', 'READY'])
    await api('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status } });
  return order;
}

module.exports = { api, pay, readyOrder };
