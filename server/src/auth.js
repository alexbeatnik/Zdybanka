import crypto from 'node:crypto';
import { q } from './db.js';
import { now } from './util.js';
import { tr } from './i18n.js';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [alg, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const expected = Buffer.from(hash, 'base64');
    const actual = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), expected.length);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function createToken(userId, device = '') {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  q.run('INSERT INTO tokens(token_hash, user_id, device, created_at, last_used) VALUES (?, ?, ?, ?, ?)', sha256(token), userId, String(device).slice(0, 200), t, t);
  return token;
}

export function revokeToken(token) {
  if (token) q.run('DELETE FROM tokens WHERE token_hash = ?', sha256(token));
}

export function revokeOtherTokens(userId, keepToken) {
  q.run('DELETE FROM tokens WHERE user_id = ? AND token_hash != ?', userId, sha256(keepToken || ''));
}

export function userByToken(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const h = sha256(token);
  const row = q.get('SELECT u.*, t.last_used AS token_last_used FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?', h);
  if (!row) return null;
  const t = now();
  if (t - row.token_last_used > 300) q.run('UPDATE tokens SET last_used = ? WHERE token_hash = ?', t, h);
  return row;
}

export function touch(user) {
  const t = now();
  if (t - user.last_seen > 30) {
    q.run('UPDATE users SET last_seen = ? WHERE id = ?', t, user.id);
    user.last_seen = t;
  }
}

export function tokenFromRequest(req) {
  const h = req.get('authorization');
  if (h && h.startsWith('Bearer ')) return h.slice(7).trim();
  return null;
}

export function authOptional(req, res, next) {
  req.token = tokenFromRequest(req);
  req.user = userByToken(req.token);
  if (req.user) touch(req.user);
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: tr('Потрібно увійти') });
  next();
}

/** Те, що стосується всього пристрою (папки з диска, канали новин, місце), змінює лише його власник. */
export function requireOwner(req, res, next) {
  if (!req.user) return res.status(401).json({ error: tr('Потрібно увійти') });
  if (!req.user.is_owner) return res.status(403).json({ error: tr('Лише для власника пристрою') });
  next();
}

// Простий захист від підбору пароля: 10 невдалих спроб за 10 хвилин з однієї адреси.
const attempts = new Map();
const THROTTLE_MS = 10 * 60 * 1000;
export function loginThrottle(ip) {
  const t = Date.now();
  const a = attempts.get(ip);
  if (a && t - a.first > THROTTLE_MS) attempts.delete(ip);
  const cur = attempts.get(ip);
  return {
    blocked: !!cur && cur.count >= 10,
    fail() {
      const c = attempts.get(ip);
      if (c) c.count++;
      else {
        for (const [who, old] of attempts) if (t - old.first > THROTTLE_MS) attempts.delete(who); // давні більше не рахуються
        attempts.set(ip, { first: t, count: 1 });
      }
    },
    ok() {
      attempts.delete(ip);
    },
  };
}
