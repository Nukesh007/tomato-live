// Read model: order JSON, ETA and realtime publishing.
const { redis } = require('./store');
const { ApiError, km } = require('./util');
const SPEED_KMH = 25, PREP_MIN = 10;

async function load(id) {
  const o = await redis.hgetall(`order:${id}`);
  if (!o.id) throw new ApiError(404, 'NOT_FOUND', 'Order not found');
  return o;
}

async function view(o) {
  const pickup = { lat: +o.pickup_lat, lng: +o.pickup_lng };
  const drop = { lat: +o.drop_lat, lng: +o.drop_lng };
  let rider = null;
  if (o.rider_id) {
    const [pos] = await redis.geopos('riders:geo', o.rider_id);
    rider = { id: o.rider_id, location: pos ? { lng: +pos[0], lat: +pos[1] } : null };
  }
  const minutes = (d) => (d / SPEED_KMH) * 60;
  let eta = null;
  if (!['DELIVERED', 'CANCELLED'].includes(o.status)) {
    const from = rider?.location;
    if (o.status === 'PICKED_UP') eta = minutes(km(from || pickup, drop));
    else {
      const prepLeft = o.status === 'READY' ? 0 : Math.max(0, PREP_MIN - (Date.now() - +o.at_PLACED) / 60000);
      eta = Math.max(prepLeft, from ? minutes(km(from, pickup)) : 3) + minutes(km(pickup, drop));
    }
    eta = Math.max(1, Math.ceil(eta));
  }
  return {
    id: o.id, status: o.status, total: +o.total, paid: o.paid === '1',
    customer_id: o.customer_id, restaurant_id: o.restaurant_id,
    items: JSON.parse(o.items), pickup, drop, rider, eta_minutes: eta,
  };
}

async function publish(id, type) {
  const order = await view(await load(id));
  await redis.publish('track', JSON.stringify({ type, order }));
}

function assertCanSee(o, user) {
  const owner = { customer: o.customer_id, restaurant: o.restaurant_id, rider: o.rider_id }[user.role];
  if (user.role !== 'admin' && owner !== user.sub) throw new ApiError(403, 'FORBIDDEN', 'Not your order');
}

module.exports = { load, view, publish, assertCanSee };
