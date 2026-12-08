import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth, createLoginLimiter, normalizeEmail } from './auth.js';
import { openDatabase } from './db.js';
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

/** Wires storage, auth, payouts and HTTP together. Tests call this with an in-memory DB and fake rates. */
export function buildApp({ config, rates, provider, now = () => Date.now() }) {
  const db = openDatabase(config.dbPath);
  const auth = createAuth({ db, now });
  const seeded = auth.ensureMerchant({ email: config.merchantEmail, password: config.merchantPassword });
  const payouts = createPayoutService({ db, config, rates, provider, now });
  const limiter = createLoginLimiter({ now });
  const ctx = { config, rates, provider, auth, payouts, limiter };

  async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url, ctx);
      else await serveStatic(req, res, url.pathname);
    } catch (err) {
      sendError(res, err);
    }
  }

  return { db, auth, payouts, handler, seeded };
}

async function handleApi(req, res, url, ctx) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/config') return sendJson(res, 200, publicConfig(ctx));
  if (route === 'POST /api/auth/login') return login(req, res, ctx);

  const token = readCookie(req, SESSION_COOKIE);
  const merchant = ctx.auth.merchantFromToken(token);
  if (!merchant) throw new AppError(401, 'unauthenticated', 'Please sign in to continue');

  switch (route) {
    case 'POST /api/auth/logout':
      ctx.auth.destroySession(token);
      return sendJson(res, 200, { ok: true }, { 'set-cookie': clearCookie(ctx.config.cookieSecure) });

    case 'GET /api/auth/me':
      return sendJson(res, 200, { merchant: { email: merchant.email } });

    case 'GET /api/summary':
      return sendJson(res, 200, ctx.payouts.getSummary(merchant.id));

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
      const { withdrawal, replayed } = ctx.payouts.createWithdrawal(merchant.id, await readJson(req));
      return sendJson(res, replayed ? 200 : 201, { withdrawal, replayed });
    }

    case 'GET /api/withdrawals':
      return sendJson(res, 200, { withdrawals: ctx.payouts.listWithdrawals(merchant.id) });

    case 'GET /api/ledger':
      return sendJson(res, 200, { entries: ctx.payouts.listLedger(merchant.id) });

    case 'POST /api/sandbox/topup':
      return sendJson(res, 200, ctx.payouts.topUp(merchant.id, await readJson(req)));

    default:
      throw new AppError(404, 'not_found', 'No such endpoint');
  }
}

function publicConfig({ config, provider }) {
  return {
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

  const key = `${req.socket.remoteAddress}|${normalizeEmail(email)}`;
  if (!ctx.limiter.allowed(key)) {
    throw new AppError(429, 'too_many_attempts', 'Too many failed sign-in attempts. Try again in 15 minutes.');
  }
  const merchant = ctx.auth.authenticate(email, password);
  if (!merchant) {
    ctx.limiter.recordFailure(key);
    throw new AppError(401, 'invalid_credentials', 'Email or password is incorrect');
  }
  ctx.limiter.reset(key);

  const { token, ttlSeconds } = ctx.auth.createSession(merchant.id);
  return sendJson(
    res,
    200,
    { merchant: { email: merchant.email } },
    { 'set-cookie': sessionCookie(token, ttlSeconds, ctx.config.cookieSecure) },
  );
}

/** Only JSON bodies are accepted. A cross-site HTML form cannot send application/json without a CORS preflight, which blocks CSRF. */
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new AppError(413, 'payload_too_large', 'Request body is too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new AppError(415, 'unsupported_media_type', 'Send the request body as application/json');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badRequest('invalid_json', 'Request body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('invalid_json', 'Request body must be a JSON object');
  }
  return parsed;
}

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
