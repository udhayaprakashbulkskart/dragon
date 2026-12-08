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
const firstRow = (rows) => rows[0] ?? null;

let decoyHash = null;
/** Lets an unknown email cost the same scrypt time as a known one, so timing does not reveal which emails exist. */
function decoy() {
  decoyHash ??= hashPassword(randomBytes(16).toString('hex'));
  return decoyHash;
}

/** Merchant accounts and server-side sessions. Session tokens are stored hashed. All state lives in Postgres. */
export function createAuth({ db, now = () => Date.now(), sessionTtlMs = SESSION_TTL_MS }) {
  return {
    /**
     * Creates the merchant on first run. When a password is supplied it becomes the password on every start,
     * but only when it differs from the stored hash, so warm starts do not write.
     */
    async ensureMerchant({ email, password }) {
      const normalized = normalizeEmail(email);
      if (!normalized) throw new Error('MERCHANT_EMAIL is required');

      const existing = firstRow(
        await db.query('SELECT id, password_hash FROM merchants WHERE email = $1', [normalized]),
      );
      if (existing) {
        if (password && !verifyPassword(password, existing.password_hash)) {
          await db.query('UPDATE merchants SET password_hash = $1 WHERE id = $2', [
            hashPassword(password),
            existing.id,
          ]);
        }
        return { created: false, generatedPassword: null };
      }

      const chosen = password || randomBytes(12).toString('base64url');
      const inserted = await db.query(
        'INSERT INTO merchants (email, password_hash, created_at) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id',
        [normalized, hashPassword(chosen), now()],
      );
      if (inserted.length === 0) return { created: false, generatedPassword: null };
      return { created: true, generatedPassword: password ? null : chosen };
    },

    async authenticate(email, password) {
      const row = firstRow(
        await db.query('SELECT id, email, password_hash FROM merchants WHERE email = $1', [normalizeEmail(email)]),
      );
      if (!row) {
        verifyPassword(password, decoy());
        return null;
      }
      return verifyPassword(password, row.password_hash) ? { id: row.id, email: row.email } : null;
    },

    async createSession(merchantId) {
      const token = randomBytes(32).toString('base64url');
      const ts = now();
      await db.query('DELETE FROM sessions WHERE expires_at <= $1', [ts]);
      await db.query('INSERT INTO sessions (token_hash, merchant_id, expires_at) VALUES ($1, $2, $3)', [
        sha256Hex(token),
        merchantId,
        ts + sessionTtlMs,
      ]);
      return { token, ttlSeconds: Math.floor(sessionTtlMs / 1000) };
    },

    async merchantFromToken(token) {
      if (!token) return null;
      return firstRow(
        await db.query(
          'SELECT m.id, m.email FROM sessions s JOIN merchants m ON m.id = s.merchant_id WHERE s.token_hash = $1 AND s.expires_at > $2',
          [sha256Hex(token), now()],
        ),
      );
    },

    async destroySession(token) {
      if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256Hex(token)]);
    },
  };
}

/**
 * Counts failed sign-ins per key (client IP + email) and blocks the key after `max` failures inside `windowMs`.
 * Counters live in Postgres, so every serverless instance sees the same state.
 */
export function createLoginLimiter({ db, max = 10, windowMs = 15 * 60_000, now = () => Date.now() }) {
  return {
    async allowed(key) {
      const row = firstRow(await db.query('SELECT failures, reset_at FROM login_failures WHERE key = $1', [key]));
      if (!row || row.reset_at <= now()) return true;
      return row.failures < max;
    },

    async recordFailure(key) {
      const ts = now();
      await db.query('DELETE FROM login_failures WHERE reset_at <= $1', [ts]);
      await db.query(
        `INSERT INTO login_failures (key, failures, reset_at) VALUES ($1, 1, $2)
         ON CONFLICT (key) DO UPDATE SET
           failures = CASE WHEN login_failures.reset_at > $3 THEN login_failures.failures + 1 ELSE 1 END,
           reset_at = CASE WHEN login_failures.reset_at > $3 THEN login_failures.reset_at ELSE $2 END`,
        [key, ts + windowMs, ts],
      );
    },

    async reset(key) {
      await db.query('DELETE FROM login_failures WHERE key = $1', [key]);
    },
  };
}
