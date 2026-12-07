// Serves the app and mints single-use ephemeral tokens for the Gemini Live API,
// so the API key never reaches the browser. No runtime dependencies.

import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

// ENV_FILE points at another env file, such as a secret mounted as a file; it must exist. .env is optional.
if (process.env.ENV_FILE) {
  process.loadEnvFile(process.env.ENV_FILE);
} else {
  try {
    process.loadEnvFile();
  } catch {
    /* .env is optional */
  }
}

const env = process.env;
const PORT = Number(env.PORT) || 5173;
const HOST = env.HOST || '127.0.0.1';
const API_KEY = env.GEMINI_API_KEY || '';
const MODEL = env.GEMINI_MODEL || 'gemini-4-live-translate';
const APP_PASSWORD = env.APP_PASSWORD || '';
const EDGE_SECRET = env.EDGE_SECRET || '';
const TOKEN_TTL_MIN = Number(env.TOKEN_TTL_MIN) || 30;
const MOCK = env.MOCK_GEMINI === '1';

const API_VERSION = 'v1beta'; // ephemeral tokens for live translation exist only in v1beta
const TOKEN_ENDPOINT = `https://generativelanguage.googleapis.com/${API_VERSION}/auth_tokens`;
const LIVE_ENDPOINT = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${API_VERSION}.GenerativeService.BidiGenerateContentConstrained`;
const MAX_TOKENS_PER_MINUTE = 30;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "connect-src 'self' wss://generativelanguage.googleapis.com",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

class HttpError extends Error {
  constructor(status, message, fatal = false) {
    super(message);
    this.status = status;
    this.fatal = fatal;
  }
}

const tokenTimes = [];
function takeTokenSlot() {
  const now = Date.now();
  while (tokenTimes.length && now - tokenTimes[0] > 60_000) tokenTimes.shift();
  if (tokenTimes.length >= MAX_TOKENS_PER_MINUTE) return false;
  tokenTimes.push(now);
  return true;
}

/** @returns {Promise<string>} WebSocket URL carrying a fresh single-use token */
async function createSessionUrl() {
  const now = Date.now();
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
    body: JSON.stringify({
      uses: 1,
      expireTime: new Date(now + TOKEN_TTL_MIN * 60_000).toISOString(),
      newSessionExpireTime: new Date(now + 60_000).toISOString(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.name) {
    const reason = body.error?.message || `HTTP ${response.status}`;
    // A rejected key or request will not fix itself by retrying.
    throw new HttpError(502, `Gemini rejected the token request: ${reason}`, [400, 401, 403].includes(response.status));
  }
  return `${LIVE_ENDPOINT}?access_token=${encodeURIComponent(body.name)}`;
}

function safeEqual(value, expected) {
  const a = Buffer.from(String(value ?? ''));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAuthorized(req) {
  if (!APP_PASSWORD) return true;
  const [scheme, encoded = ''] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic') return false;
  return safeEqual(Buffer.from(encoded, 'base64').toString().replace(/^[^:]*:/, ''), APP_PASSWORD);
}

// Behind an edge proxy (e.g. a Cloudflare Worker with Cloudflare Access in front of Cloud Run) every
// request must carry the shared secret, so the platform URL cannot bypass the edge and its access
// policy. Only then is x-original-host, the public host, trusted for the same-origin check.
function isFromEdge(req) {
  const { 'x-edge-secret': secret, 'x-original-host': originalHost } = req.headers;
  delete req.headers['x-edge-secret'];
  delete req.headers['x-original-host'];
  if (!EDGE_SECRET) return true;
  if (!safeEqual(secret, EDGE_SECRET)) return false;
  if (originalHost) req.headers.host = originalHost;
  return true;
}

// Blocks DNS rebinding and cross-site token requests when bound to loopback.
function isAllowedHost(req) {
  if (!LOOPBACK.has(HOST)) return true;
  const host = (req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return LOOPBACK.has(host);
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  return !origin || new URL(origin).host === req.headers.host;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveStatic(req, res, pathname) {
  const relative = decodeURIComponent(pathname).replace(/\/$/, '/index.html');
  const file = normalize(join(PUBLIC_DIR, relative));
  if (!file.startsWith(PUBLIC_DIR) || !TYPES[extname(file)]) throw new HttpError(404, 'Not found');
  const data = await readFile(file).catch(() => {
    throw new HttpError(404, 'Not found');
  });
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)], 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
  res.end(req.method === 'HEAD' ? undefined : data);
}

async function handle(req, res) {
  if (!isFromEdge(req)) throw new HttpError(403, 'Forbidden');
  if (!isAllowedHost(req)) throw new HttpError(403, 'Host not allowed');
  if (!isAuthorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Live Translate", charset="UTF-8"' });
    return res.end();
  }
  const { pathname } = new URL(req.url, 'http://localhost');

  if (pathname === '/api/config') {
    return sendJson(res, 200, { model: MODEL, mock: MOCK, hasKey: MOCK || Boolean(API_KEY) });
  }
  if (pathname === '/api/token') {
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
    if (!isSameOrigin(req)) throw new HttpError(403, 'Origin not allowed');
    if (!takeTokenSlot()) throw new HttpError(429, 'Too many token requests, try again shortly');
    if (MOCK) return sendJson(res, 200, { url: `ws://${req.headers.host}/mock-live?access_token=mock-${Date.now()}` });
    if (!API_KEY) throw new HttpError(500, 'GEMINI_API_KEY is not set (.env file or environment)', true);
    return sendJson(res, 200, { url: await createSessionUrl() });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  return serveStatic(req, res, pathname);
}

export function createServer() {
  return http.createServer((req, res) =>
    handle(req, res).catch((error) => {
      if (!(error instanceof HttpError || error instanceof URIError)) console.error(error);
      const status = error instanceof HttpError ? error.status : error instanceof URIError ? 400 : 500;
      if (!res.headersSent) sendJson(res, status, { error: error.message, fatal: Boolean(error.fatal) });
      else res.end();
    }),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!LOOPBACK.has(HOST) && !APP_PASSWORD && !EDGE_SECRET && !MOCK) {
    console.error(`HOST=${HOST} exposes the server on the network: set APP_PASSWORD or EDGE_SECRET, otherwise anyone can use your API key.`);
    process.exit(1);
  }
  const server = createServer();
  if (MOCK) {
    const { attachMockGemini } = await import('./mock/gemini-mock.js');
    attachMockGemini(server, { goAwayAfterMs: Number(env.MOCK_GOAWAY_MS) || 0 });
  }
  server.listen(PORT, HOST, () => {
    const host = LOOPBACK.has(HOST) ? 'localhost' : HOST;
    console.log(`Live Translate on http://${host}:${PORT}${MOCK ? '  (demo mode, Gemini simulated)' : ''}`);
    if (!MOCK && !API_KEY) console.warn('Warning: GEMINI_API_KEY is not set (.env file or environment)');
  });
}
