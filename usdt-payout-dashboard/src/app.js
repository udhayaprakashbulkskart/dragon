import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth, createLoginLimiter, normalizeEmail } from './auth.js';
import { AppError, badRequest } from './errors.js';
import { formatUsdt, MICRO_PER_USDT } from './money.js';
import { NETWORKS } from './networks.js';
import { createPayoutService } from './payouts.js';

const PUBLIC_DIR = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const SESSION_COOKIE = 'sid';
const MAX_BODY_BYTES = 16 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

/**
 * Wires auth, payouts and HTTP together around an already-migrated database.
 * Tests call this with an in-memory database and fake rates. Production uses runtime.js.
 */
export function buildApp({ config, rates, provider, db, now = () => Date.now() }) {
  const auth = createAuth({ db, now });
  const payouts = createPayoutService({ db, config, rates, provider, now });
  const limiter = createLoginLimiter({ db, now });
  const ctx = { config, rates, provider, db, auth, payouts, limiter };

  async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url, ctx);
      else await serveStatic(req, res, url.pathname);
    } catch (err) {
      sendError(res, err);
    }
  }

  return { auth, payouts, handler };
}

async function handleApi(req, res, url, ctx) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/config') return sendJson(res, 200, publicConfig(ctx));
  if (route === 'POST /api/auth/login') {
    if (!ctx.config.loginRequired) throw new AppError(404, 'login_disabled', 'Sign-in is turned off for this deployment');
    return login(req, res, ctx);
  }

  const token = readCookie(req, SESSION_COOKIE);
  const merchant = await currentMerchant(ctx, token);
  if (!merchant) throw new AppError(401, 'unauthenticated', 'Please sign in to continue');

  switch (route) {
    case 'POST /api/auth/logout':
      if (ctx.config.loginRequired) await ctx.auth.destroySession(token);
      return sendJson(res, 200, { ok: true }, { 'set-cookie': clearCookie(ctx.config.cookieSecure) });

    case 'GET /api/auth/me':
      return sendJson(res, 200, { merchant: { email: merchant.email } });

    case 'GET /api/summary':
      return sendJson(res, 200, await ctx.payouts.getSummary(merchant.id));

    case 'GET /api/rate': {
      const rate = await ctx.rates.getRate();
      return sendJson(res, 200, {
        rate: rate.rate.toFixed(4),
        source: rate.source,
        label: rate.label,
        fetchedAt: new Date(rate.fetchedAt).toISOString(),
        stale: rate.stale,
      });
    }

    case 'POST /api/quotes':
      return sendJson(res, 201, await ctx.payouts.createQuote(merchant.id, await readJson(req)));

    case 'POST /api/withdrawals': {
      const { withdrawal, replayed } = await ctx.payouts.createWithdrawal(merchant.id, await readJson(req));
      let result = withdrawal;
      if (!replayed && ctx.config.inlineWorker) {
        // A serverless instance may be frozen once the response is sent, so settle queued work first.
        await ctx.payouts.processPending({ limit: 10 }).catch((err) => console.error('[inline-worker]', err));
        result = (await ctx.payouts.getWithdrawal(merchant.id, withdrawal.id)) ?? withdrawal;
      }
      return sendJson(res, replayed ? 200 : 201, { withdrawal: result, replayed });
    }

    case 'GET /api/withdrawals':
      return sendJson(res, 200, { withdrawals: await ctx.payouts.listWithdrawals(merchant.id) });

    case 'GET /api/ledger':
      return sendJson(res, 200, { entries: await ctx.payouts.listLedger(merchant.id) });

    case 'POST /api/sandbox/topup':
      return sendJson(res, 200, await ctx.payouts.topUp(merchant.id, await readJson(req)));

    default:
      throw new AppError(404, 'not_found', 'No such endpoint');
  }
}

/**
 * With login on, the session cookie identifies the merchant. With LOGIN_REQUIRED=false every request acts as the
 * configured merchant, so there is no sign-in step.
 */
async function currentMerchant(ctx, token) {
  if (ctx.config.loginRequired) return ctx.auth.merchantFromToken(token);
  const [row] = await ctx.db.query('SELECT id, email FROM merchants WHERE email = $1', [
    normalizeEmail(ctx.config.merchantEmail),
  ]);
  return row ?? null;
}

function publicConfig({ config, provider }) {
  return {
    loginRequired: config.loginRequired,
    sandbox: provider.name === 'sandbox',
    networks: Object.values(NETWORKS).map((n) => ({
      id: n.id,
      label: n.label,
      feeUsdt: formatUsdt(Math.round(config.networkFeesUsdt[n.id] * MICRO_PER_USDT)),
      addressHint: n.addressHint,
    })),
    limits: {
      minInr: config.minWithdrawalInr,
      maxInr: config.maxWithdrawalInr,
      minNetUsdt: config.minNetUsdt,
    },
    markupBps: config.markupBps,
    quoteTtlSeconds: config.quoteTtlSeconds,
  };
}

async function login(req, res, ctx) {
  const body = await readJson(req);
  const email = typeof body.email === 'string' ? body.email : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) throw badRequest('missing_fields', 'Email and password are required');

  const key = `${clientIp(req, ctx.config)}|${normalizeEmail(email)}`;
  if (!(await ctx.limiter.allowed(key))) {
    throw new AppError(429, 'too_many_attempts', 'Too many failed sign-in attempts. Try again in 15 minutes.');
  }
  const merchant = await ctx.auth.authenticate(email, password);
  if (!merchant) {
    await ctx.limiter.recordFailure(key);
    throw new AppError(401, 'invalid_credentials', 'Email or password is incorrect');
  }
  await ctx.limiter.reset(key);

  const { token, ttlSeconds } = await ctx.auth.createSession(merchant.id);
  return sendJson(
    res,
    200,
    { merchant: { email: merchant.email } },
    { 'set-cookie': sessionCookie(token, ttlSeconds, ctx.config.cookieSecure) },
  );
}

/** On Vercel, x-vercel-forwarded-for is set by the platform. Elsewhere the socket address is used. */
function clientIp(req, config) {
  if (config.serverless) {
    const forwarded = String(req.headers['x-vercel-forwarded-for'] ?? '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

/**
 * Only JSON bodies are accepted. A cross-site HTML form cannot send application/json without a CORS preflight,
 * which blocks CSRF. Vercel reads the body before the handler runs and exposes it as req.body, so that is used
 * when present. Otherwise the stream is read.
 */
async function readJson(req) {
  const payload = req.body !== undefined ? req.body : await readBody(req);
  if (payload === null || payload === undefined || payload === '') return {};
  if (Buffer.isBuffer(payload) && payload.length === 0) return {};

  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new AppError(415, 'unsupported_media_type', 'Send the request body as application/json');
  }
  if (isPlainObject(payload)) return payload;

  const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new AppError(413, 'payload_too_large', 'Request body is too large');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest('invalid_json', 'Request body is not valid JSON');
  }
  if (!isPlainObject(parsed)) throw badRequest('invalid_json', 'Request body must be a JSON object');
  return parsed;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new AppError(413, 'payload_too_large', 'Request body is too large');
    chunks.push(chunk);
  }
  return size === 0 ? null : Buffer.concat(chunks);
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value);

function readCookie(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function sessionCookie(token, maxAge, secure) {
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

function clearCookie(secure) {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function sendText(res, status, text) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function sendError(res, err) {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (err instanceof AppError) {
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
    return;
  }
  console.error('[server]', err);
  sendJson(res, 500, { error: { code: 'internal_error', message: 'Something went wrong. Please try again.' } });
}

/** Local development only. On Vercel the CDN serves public/ and this path is never reached. */
async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');

  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    return sendText(res, 404, 'Not found');
  }
  const filePath = resolve(PUBLIC_DIR, relative);
  if (!filePath.startsWith(PUBLIC_DIR + sep)) return sendText(res, 404, 'Not found');

  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    sendText(res, 404, 'Not found');
  }
}
