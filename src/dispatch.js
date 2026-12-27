// Queue-driven worker. q:dispatch is a sorted set: member = orderId, score = when to look again.
// A job stays queued until the order is assigned or closed, so a restart loses nothing.
const { randomUUID } = require('crypto');
const { redis } = require('./store');

const RADIUS_KM = Number(process.env.DISPATCH_RADIUS_KM || 5);
const OFFER_TTL_MS = Number(process.env.OFFER_TTL_MS || 30000);

function startWorker() {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const due = await redis.zrangebyscore('q:dispatch', 0, Date.now(), 'LIMIT', 0, 200);
      for (const id of due) await redis.offer(id, Date.now(), RADIUS_KM, OFFER_TTL_MS, randomUUID());
    } catch (e) { console.error('dispatch', e.message); }
    busy = false;
  }, 200);

  // Riders silent for 60 s go offline.
  setInterval(async () => {
    try {
      const stale = await redis.zrangebyscore('riders:seen', 0, Date.now() - 60000);
      if (stale.length) await redis.multi().zrem('riders:geo', ...stale).zrem('riders:seen', ...stale).exec();
    } catch (e) { console.error('sweep', e.message); }
  }, 5000);
}
module.exports = { startWorker };
