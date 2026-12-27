const express = require('express');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const swagger = require('swagger-ui-express');
const { redis, url, Redis } = require('./store');
const { startWorker } = require('./dispatch');
const { load, view, publish, assertCanSee } = require('./orders');
const { ask, classify } = require('./support');
const { ApiError, bad, wrap, sign, auth, point, hashPassword, checkPassword } = require('./util');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb', verify: (req, res, buf) => { req.raw = buf; } }));
app.use('/docs', swagger.serve, swagger.setup(require('./openapi')));
app.get(['/', '/health'], wrap(async (req, res) => { await redis.ping(); res.json({ ok: true, docs: '/docs' }); }));

const id = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;

// Fixed-window limit. Not used on location pings, which are high frequency by design.
const limit = (name, max) => wrap(async (req, res, next) => {
  const key = `rl:${name}:${req.ip}:${Math.floor(Date.now() / 60000)}`;
  const [[, n]] = await redis.multi().incr(key).expire(key, 60).exec();
  if (n > max) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests');
  next();
});

// ---------- auth ----------
app.post('/api/auth/register', limit('register', 30), wrap(async (req, res) => {
  const { email, password, role, location } = req.body || {};
  if (typeof email !== 'string' || !email.includes('@')) throw bad('valid email required');
  if (typeof password !== 'string' || password.length < 8) throw bad('password needs 8+ characters');
  if (!['customer', 'restaurant', 'rider', 'admin'].includes(role)) throw bad('invalid role');
  if (role === 'admin' && (!process.env.ADMIN_SECRET || req.headers['x-admin-secret'] !== process.env.ADMIN_SECRET))
    throw new ApiError(403, 'FORBIDDEN', 'Admin secret required');
  const place = role === 'restaurant' ? point(location) : null;
  const userId = id(role.slice(0, 4));
  const key = `user:${email.toLowerCase()}`;
  if (!(await redis.hsetnx(key, 'id', userId))) throw new ApiError(409, 'CONFLICT', 'Email already registered');
  await redis.hset(key, 'role', role, 'password', hashPassword(password));
  if (role === 'restaurant') await redis.hset(`restaurant:${userId}`, place);
  if (role === 'rider') await redis.hset(`rider:${userId}`, 'capacity', 2, 'load', 0);
  res.status(201).json({ id: userId, token: sign(userId, role) });
}));

app.post('/api/auth/login', limit('login', 30), wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const u = await redis.hgetall(`user:${String(email).toLowerCase()}`);
  if (!u.password || typeof password !== 'string' || !checkPassword(password, u.password))
    throw new ApiError(401, 'UNAUTHORIZED', 'Wrong email or password');
  res.json({ id: u.id, token: sign(u.id, u.role) });
}));

// ---------- test hook ----------
app.post('/api/eval/actors', wrap(async (req, res) => {
  if (process.env.EVAL_MODE !== 'true') throw new ApiError(404, 'NOT_FOUND', 'Not found');
  const b = req.body || {};
  const near = point(b.near, 'near');
  const count = (v) => Math.min(Math.max(parseInt(v, 10) || 0, 0), 1000);
  const capacity = count(b.rider_capacity) || 2;
  const out = { riders: [], restaurants: [], customers: [] };
  const pipe = redis.pipeline();
  const jitter = () => (Math.random() - 0.5) * 0.01;
  for (let i = 0; i < count(b.riders); i++) {
    const rid = id('ride');
    pipe.hset(`rider:${rid}`, 'capacity', capacity, 'load', 0);
    out.riders.push({ id: rid, token: sign(rid, 'rider'), capacity });
  }
  for (let i = 0; i < count(b.restaurants); i++) {
    const rid = id('rest');
    pipe.hset(`restaurant:${rid}`, { lat: near.lat + jitter(), lng: near.lng + jitter() });
    out.restaurants.push({ id: rid, token: sign(rid, 'restaurant') });
  }
  for (let i = 0; i < count(b.customers); i++) {
    const cid = id('cust');
    out.customers.push({ id: cid, token: sign(cid, 'customer') });
  }
  await pipe.exec();
  res.json(out);
}));

// ---------- orders ----------
app.post('/api/orders', auth('customer'), wrap(async (req, res) => {
  const key = req.headers['idempotency-key'];
  if (!key || key.length > 200) throw bad('Idempotency-Key header required');
  const b = req.body || {};
  const restaurantId = b.restaurant_id || b.restaurantId;
  const r = await redis.hgetall(`restaurant:${restaurantId}`);
  if (!r.lat) throw bad('unknown restaurant_id');
  const items = b.items ?? [];
  const valid = Array.isArray(items) && items.every((i) => i && Number(i.qty ?? i.quantity ?? 1) > 0 && Number(i.price ?? 100) >= 0);
  if (!valid || (!items.length && !(Number(b.total) > 0))) throw bad('items (or a positive total) required');
  const total = items.length
    ? items.reduce((s, i) => s + Number(i.price ?? 100) * Number(i.qty ?? i.quantity ?? 1), 0)
    : Number(b.total);
  const given = b.drop || b.dropoff || b.delivery_location || b.location;
  const drop = given ? point(given, 'drop') : { lat: +r.lat, lng: +r.lng };
  const orderId = id('ord');
  const fields = {
    id: orderId, status: 'PLACED', customer_id: req.user.sub, restaurant_id: restaurantId,
    items: JSON.stringify(items), total: Math.round(total * 100) / 100, paid: 0,
    pickup_lat: r.lat, pickup_lng: r.lng, drop_lat: drop.lat, drop_lng: drop.lng, at_PLACED: Date.now(),
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex');
  const [result, finalId] = await redis.createOrder(`idem:${req.user.sub}:${key}`, hash, orderId, ...Object.entries(fields).flat());
  if (result === 'conflict') throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Key already used with a different body');
  res.status(result === 'new' ? 201 : 200).json(await view(await load(finalId)));
}));

app.get('/api/orders/:id', auth(), wrap(async (req, res) => {
  const o = await load(req.params.id);
  assertCanSee(o, req.user);
  res.json(await view(o));
}));

app.post('/api/orders/:id/status', auth(), wrap(async (req, res) => {
  const to = req.body?.status;
  if (!['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(to)) throw bad('invalid status');
  const result = await redis.transition(req.params.id, to, req.user.role, req.user.sub, Date.now());
  const errors = {
    not_found: [404, 'NOT_FOUND', 'Order not found'],
    forbidden: [403, 'FORBIDDEN', 'You cannot make this change'],
    illegal: [409, 'ILLEGAL_TRANSITION', `Cannot move to ${to}`],
    unpaid: [409, 'PAYMENT_REQUIRED', 'Payment has not succeeded'],
    no_rider: [409, 'NO_RIDER', 'No rider assigned'],
  };
  if (errors[result]) throw new ApiError(...errors[result]);
  await publish(req.params.id, 'status');
  res.json(await view(await load(req.params.id)));
}));

// SSE. Redis pub/sub means any instance can serve any subscriber.
const bus = new EventEmitter().setMaxListeners(0);
const sub = new Redis(url);
sub.subscribe('track');
sub.on('message', (_, msg) => { const e = JSON.parse(msg); bus.emit(e.order.id, e); });

app.get('/api/orders/:id/track', auth(), wrap(async (req, res) => {
  const o = await load(req.params.id);
  assertCanSee(o, req.user);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  const send = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e.order)}\n\n`);
  bus.on(o.id, send);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(beat); bus.off(o.id, send); });
  send({ type: 'snapshot', order: await view(await load(o.id)) });
}));

// ---------- riders ----------
const self = (req) => {
  if (req.params.id !== req.user.sub) throw new ApiError(403, 'FORBIDDEN', 'Not your rider id');
  return req.params.id;
};

app.post('/api/riders/:id/location', auth('rider'), wrap(async (req, res) => {
  const rider = self(req);
  const { lat, lng } = point(req.body);
  const results = await redis.pipeline()
    .geoadd('riders:geo', lng, lat, rider)
    .zadd('riders:seen', Date.now(), rider)
    .smembers(`rider:${rider}:active`)
    .exec();
  for (const orderId of results[2][1]) await publish(orderId, 'location');
  res.json({ ok: true });
}));

app.get('/api/riders/:id/offers', auth('rider'), wrap(async (req, res) => {
  const rider = self(req);
  const offers = [];
  for (const orderId of await redis.smembers(`rider:${rider}:offers`)) {
    const [offerId, who, exp] = await redis.hmget(`order:${orderId}`, 'offer_id', 'offer_rider', 'offer_exp');
    if (who === rider && +exp > Date.now()) offers.push({ offer_id: offerId, order_id: orderId, expires_at: +exp });
  }
  res.json({ offers });
}));

app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), wrap(async (req, res) => {
  const rider = self(req);
  const { offerId } = req.params;
  // Find the order among this rider's offers, or active orders for a retried accept.
  const ids = await redis.sunion(`rider:${rider}:offers`, `rider:${rider}:active`);
  for (const orderId of ids) {
    if ((await redis.accept(orderId, rider, offerId, Date.now())) === 'ok') {
      await publish(orderId, 'rider_assigned');
      return res.json({ ok: true, order_id: orderId });
    }
  }
  throw new ApiError(409, 'OFFER_EXPIRED', 'Offer expired or no longer yours');
}));

// ---------- payments ----------
app.post('/api/payments/webhook', wrap(async (req, res) => {
  const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
  const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.headers['x-signature'] || '');
  const reject = () => new ApiError(401, 'INVALID_SIGNATURE', 'Bad or stale signature');
  if (!m || !req.raw || Math.abs(Date.now() / 1000 - Number(m[1])) > 300) throw reject();
  const expected = crypto.createHmac('sha256', secret).update(`${m[1]}.`).update(req.raw).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(m[2], 'hex'))) throw reject();
  const { id: eventId, type, data } = req.body;
  if (!eventId || !type) throw bad('id and type required');
  if (type !== 'payment.succeeded') return res.json({ ignored: true });
  const result = await redis.pay(eventId, String(data?.order_id), Number(data?.amount));
  if (result === 'not_found') throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  if (result === 'amount_mismatch') throw new ApiError(422, 'AMOUNT_MISMATCH', 'Amount differs from order total');
  if (result === 'ok') await publish(data.order_id, 'payment');
  res.json({ ok: true, duplicate: result === 'duplicate' });
}));

// ---------- support ----------
app.post('/api/support/ask', limit('support', 60), auth('customer', 'admin'), wrap(async (req, res) => {
  const { question, order_id } = req.body || {};
  if (typeof question !== 'string' || !question.trim() || question.length > 500) throw bad('question required (max 500 chars)');
  let orderId = order_id;
  if (!orderId) { // fall back to the customer's newest order
    let newest = 0;
    for (const x of await redis.smembers('orders')) {
      const [c, at] = await redis.hmget(`order:${x}`, 'customer_id', 'at_PLACED');
      if (c === req.user.sub && +at > newest) { newest = +at; orderId = x; }
    }
    if (!orderId) throw new ApiError(404, 'NOT_FOUND', 'You have no orders');
  }
  res.json(await ask(question, orderId, req.user));
}));

app.get('/api/admin/delays', auth('admin'), wrap(async (req, res) => {
  const delays = [];
  for (const x of await redis.smembers('orders')) {
    const o = await redis.hgetall(`order:${x}`);
    const reason = classify(o);
    if (!['NOT_DELAYED', 'CANCELLED'].includes(reason)) delays.push({ order_id: x, status: o.status, reason });
  }
  res.json({ delays });
}));

// ---------- errors: one format everywhere ----------
app.use((req, res, next) => next(new ApiError(404, 'NOT_FOUND', 'Route not found')));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  const code = err.code && err.status ? err.code : status < 500 ? 'BAD_REQUEST' : 'INTERNAL';
  res.status(status).json({ error: { code, message: status === 500 ? 'Something went wrong' : err.message } });
});

startWorker();
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`listening on ${port}`));
