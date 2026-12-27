const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const SECRET = process.env.JWT_SECRET || 'dev-only-secret';
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) throw new Error('JWT_SECRET is required');

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (msg) => new ApiError(400, 'VALIDATION_ERROR', msg);

// Forward async errors to the one error handler.
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

const sign = (id, role) => jwt.sign({ sub: id, role }, SECRET, { expiresIn: '1d' });

function auth(...roles) {
  return (req, res, next) => {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '') || req.query.token;
    try { req.user = jwt.verify(token, SECRET, { algorithms: ['HS256'] }); }
    catch { return next(new ApiError(401, 'UNAUTHORIZED', 'Missing or invalid token')); }
    if (roles.length && !roles.includes(req.user.role)) return next(new ApiError(403, 'FORBIDDEN', 'Wrong role'));
    next();
  };
}

function point(p, name = 'location') {
  const lat = Number(p?.lat), lng = Number(p?.lng);
  if (p?.lat == null || p?.lng == null || !(Math.abs(lat) <= 85) || !(Math.abs(lng) <= 180))
    throw bad(`${name} needs a valid lat and lng`);
  return { lat, lng };
}

function km(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

const hashPassword = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
const checkPassword = (pw, stored) => {
  const a = Buffer.from(hashPassword(pw, stored.split(':')[0])), b = Buffer.from(stored);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

module.exports = { ApiError, bad, wrap, sign, auth, point, km, hashPassword, checkPassword };
