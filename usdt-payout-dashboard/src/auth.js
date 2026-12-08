import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SCRYPT = { N: 16_384, r: 8, p: 1, keylen: 64 };
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function normalizeEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password, stored) {
  const [scheme, n, r, p, salt, hash] = String(stored).split('$');
  if (scheme !== 'scrypt' || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = scryptSync(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

/** Merchant accounts and server-side sessions. Session tokens are stored hashed. */
export function createAuth({ db, now = () => Date.now(), sessionTtlMs = SESSION_TTL_MS }) {
  return {
    /** Creates the merchant on first run. When a password is supplied it becomes the password on every start. */
    ensureMerchant({ email, password }) {
      const normalized = normalizeEmail(email);
      if (!normalized) throw new Error('MERCHANT_EMAIL is required');
      const existing = db.prepare('SELECT id FROM merchants WHERE email = ?').get(normalized);
      if (existing) {
        if (password) {
          db.prepare('UPDATE merchants SET password_hash = ? WHERE id = ?').run(hashPassword(password), existing.id);
        }
        return { created: false, generatedPassword: null };
      }
      const chosen = password || randomBytes(12).toString('base64url');
      db.prepare('INSERT INTO merchants (email, password_hash, created_at) VALUES (?, ?, ?)').run(
        normalized,
        hashPassword(chosen),
        now(),
      );
      return { created: true, generatedPassword: password ? null : chosen };
    },

    authenticate(email, password) {
      const row = db.prepare('SELECT id, email, password_hash FROM merchants WHERE email = ?').get(normalizeEmail(email));
      if (!row || !verifyPassword(password, row.password_hash)) return null;
      return { id: row.id, email: row.email };
    },

    createSession(merchantId) {
      const token = randomBytes(32).toString('base64url');
      const ts = now();
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(ts);
      db.prepare('INSERT INTO sessions (token_hash, merchant_id, expires_at) VALUES (?, ?, ?)').run(
        sha256Hex(token),
        merchantId,
        ts + sessionTtlMs,
      );
      return { token, ttlSeconds: Math.floor(sessionTtlMs / 1000) };
    },

    merchantFromToken(token) {
      if (!token) return null;
      return (
        db
          .prepare(
            'SELECT m.id, m.email FROM sessions s JOIN merchants m ON m.id = s.merchant_id WHERE s.token_hash = ? AND s.expires_at > ?',
          )
          .get(sha256Hex(token), now()) ?? null
      );
    },

    destroySession(token) {
      if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
    },
  };
}

/** Counts failed sign-ins per key (client IP + email) and blocks the key after `max` failures in `windowMs`. */
export function createLoginLimiter({ max = 10, windowMs = 15 * 60_000, now = () => Date.now() } = {}) {
  const buckets = new Map();

  function live(key) {
    const bucket = buckets.get(key);
    if (bucket && bucket.resetAt > now()) return bucket;
    buckets.delete(key);
    return null;
  }

  return {
    allowed(key) {
      const bucket = live(key);
      return !bucket || bucket.count < max;
    },
    recordFailure(key) {
      const bucket = live(key) ?? { count: 0, resetAt: now() + windowMs };
      bucket.count += 1;
      buckets.set(key, bucket);
    },
    reset(key) {
      buckets.delete(key);
    },
  };
}
