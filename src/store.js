// Redis is the single source of truth. Every race-sensitive change is one Lua script,
// and Redis runs a script atomically: no other command can run in the middle of it.
const Redis = require('ioredis');
const url = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const redis = new Redis(url);

// Create order + idempotency record together.
// ARGV: idemKey, bodyHash, orderId, then field/value pairs
redis.defineCommand('createOrder', { numberOfKeys: 0, lua: `
local prev = redis.call('GET', ARGV[1])
if prev then
  local id, hash = string.match(prev, '([^|]+)|(.+)')
  if hash ~= ARGV[2] then return {'conflict', id} end
  return {'replay', id}
end
redis.call('SET', ARGV[1], ARGV[3]..'|'..ARGV[2], 'EX', 86400)
redis.call('HSET', 'order:'..ARGV[3], unpack(ARGV, 4))
redis.call('SADD', 'orders', ARGV[3])
return {'new', ARGV[3]}
`});

// State machine. ARGV: orderId, newStatus, role, userId, now
redis.defineCommand('transition', { numberOfKeys: 0, lua: `
local id, to, role, user, now = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local o = 'order:'..id
local from = redis.call('HGET', o, 'status')
if not from then return 'not_found' end
local rider = redis.call('HGET', o, 'rider_id')
local isRest = role == 'restaurant' and redis.call('HGET', o, 'restaurant_id') == user
local isCust = role == 'customer' and redis.call('HGET', o, 'customer_id') == user
local isRider = role == 'rider' and rider == user
local admin = role == 'admin'
if not (admin or isRest or isCust or isRider) then return 'forbidden' end

local nextOf = {PLACED='ACCEPTED', ACCEPTED='READY', READY='PICKED_UP', PICKED_UP='DELIVERED'}
if to == 'CANCELLED' then
  if from == 'DELIVERED' or from == 'CANCELLED' then return 'illegal' end
  local early = from == 'PLACED' or from == 'ACCEPTED'
  if not (admin or (isCust and early) or (isRest and (early or from == 'READY'))) then return 'forbidden' end
else
  if nextOf[from] ~= to then return 'illegal' end
  if (to == 'ACCEPTED' or to == 'READY') and not (admin or isRest) then return 'forbidden' end
  if (to == 'PICKED_UP' or to == 'DELIVERED') and not (admin or isRider) then return 'forbidden' end
  if to == 'ACCEPTED' and redis.call('HGET', o, 'paid') ~= '1' then return 'unpaid' end
  if to == 'PICKED_UP' and not rider then return 'no_rider' end
end

redis.call('HSET', o, 'status', to, 'at_'..to, now)
if to == 'READY' then redis.call('ZADD', 'q:dispatch', now, id) end
if to == 'CANCELLED' or to == 'DELIVERED' then
  redis.call('ZREM', 'q:dispatch', id)
  local pending = redis.call('HGET', o, 'offer_rider')
  if pending then
    redis.call('HINCRBY', 'rider:'..pending, 'load', -1)
    redis.call('SREM', 'rider:'..pending..':offers', id)
    redis.call('HDEL', o, 'offer_id', 'offer_rider', 'offer_exp')
  end
  if rider and redis.call('SREM', 'rider:'..rider..':active', id) == 1 then
    redis.call('HINCRBY', 'rider:'..rider, 'load', -1)
  end
end
return 'ok'
`});

// Dispatch one order. An offer RESERVES a capacity slot, so capacity can never be exceeded.
// ARGV: orderId, now(ms), radiusKm, offerTtlMs, newOfferId
redis.defineCommand('offer', { numberOfKeys: 0, lua: `
local id, now, radius, ttl, offerId = ARGV[1], tonumber(ARGV[2]), ARGV[3], tonumber(ARGV[4]), ARGV[5]
local o, tried = 'order:'..id, 'order:'..id..':tried'
if redis.call('HGET', o, 'status') ~= 'READY' or redis.call('HGET', o, 'rider_id') then
  redis.call('ZREM', 'q:dispatch', id)
  return 'done'
end
local prev = redis.call('HGET', o, 'offer_rider')
if prev then
  local exp = tonumber(redis.call('HGET', o, 'offer_exp'))
  if exp > now then
    redis.call('ZADD', 'q:dispatch', exp, id)
    return 'waiting'
  end
  redis.call('HINCRBY', 'rider:'..prev, 'load', -1)
  redis.call('SREM', 'rider:'..prev..':offers', id)
  redis.call('HDEL', o, 'offer_id', 'offer_rider', 'offer_exp')
  redis.call('SADD', tried, prev)
end
local lng = redis.call('HGET', o, 'pickup_lng')
local lat = redis.call('HGET', o, 'pickup_lat')
local near = redis.call('GEOSEARCH', 'riders:geo', 'FROMLONLAT', lng, lat, 'BYRADIUS', radius, 'km', 'ASC')
local skipped = false
for _, r in ipairs(near) do
  local seen = tonumber(redis.call('ZSCORE', 'riders:seen', r) or 0)
  local load = tonumber(redis.call('HGET', 'rider:'..r, 'load') or 0)
  local cap = tonumber(redis.call('HGET', 'rider:'..r, 'capacity') or 1)
  if seen > now - 60000 and load < cap then
    if redis.call('SISMEMBER', tried, r) == 1 then
      skipped = true
    else
      redis.call('HINCRBY', 'rider:'..r, 'load', 1)
      redis.call('SADD', 'rider:'..r..':offers', id)
      redis.call('HSET', o, 'offer_id', offerId, 'offer_rider', r, 'offer_exp', now + ttl)
      redis.call('ZADD', 'q:dispatch', now + ttl, id)
      return 'offered'
    end
  end
end
if skipped then redis.call('DEL', tried) end -- everyone free was tried: start another round
redis.call('ZADD', 'q:dispatch', now + 2000, id)
return 'no_rider'
`});

// Accept an offer. ARGV: orderId, riderId, offerId, now
redis.defineCommand('accept', { numberOfKeys: 0, lua: `
local id, r, offerId, now = ARGV[1], ARGV[2], ARGV[3], tonumber(ARGV[4])
local o = 'order:'..id
if redis.call('HGET', o, 'rider_id') == r and redis.call('HGET', o, 'accepted_offer') == offerId then return 'ok' end
if redis.call('HGET', o, 'status') ~= 'READY' or redis.call('HGET', o, 'offer_id') ~= offerId
  or redis.call('HGET', o, 'offer_rider') ~= r or tonumber(redis.call('HGET', o, 'offer_exp')) <= now then
  return 'expired'
end
redis.call('HSET', o, 'rider_id', r, 'accepted_offer', offerId, 'at_ASSIGNED', now)
redis.call('HDEL', o, 'offer_id', 'offer_rider', 'offer_exp')
redis.call('SREM', 'rider:'..r..':offers', id)
redis.call('SADD', 'rider:'..r..':active', id)
redis.call('ZREM', 'q:dispatch', id)
return 'ok'
`});

// Payment event, processed at most once. ARGV: eventId, orderId, amount
redis.defineCommand('pay', { numberOfKeys: 0, lua: `
if redis.call('SISMEMBER', 'payment:events', ARGV[1]) == 1 then return 'duplicate' end
local o = 'order:'..ARGV[2]
local total = redis.call('HGET', o, 'total')
if not total then return 'not_found' end
if tonumber(total) ~= tonumber(ARGV[3]) then return 'amount_mismatch' end
redis.call('SADD', 'payment:events', ARGV[1])
redis.call('HSET', o, 'paid', 1)
return 'ok'
`});

module.exports = { redis, url, Redis };
