import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

// server.js reads its environment at import time: set it first.
delete process.env.GEMINI_API_KEY;
process.env.MOCK_GEMINI = '1';
process.env.HOST = '127.0.0.1';
delete process.env.APP_PASSWORD;
delete process.env.EDGE_SECRET;
const mockMod = await import('../server.js');

// Same module again with a different environment (cache-busting query string).
process.env.MOCK_GEMINI = '';
const noKeyMod = await import('../server.js?nokey');

// Behind an edge proxy, bound to all interfaces as in a container.
const EDGE_SECRET = 'edge-secret-for-tests';
process.env.MOCK_GEMINI = '1';
process.env.HOST = '0.0.0.0';
process.env.EDGE_SECRET = EDGE_SECRET;
const edgeMod = await import('../server.js?edge');

// Configuration from ENV_FILE, as when a secret is mounted as a file.
const envFile = join(tmpdir(), `live-translate-test-${process.pid}.env`);
writeFileSync(envFile, 'GEMINI_API_KEY=from-env-file\n');
process.env.MOCK_GEMINI = '';
delete process.env.EDGE_SECRET;
process.env.ENV_FILE = envFile;
const envFileMod = await import('../server.js?envfile');
delete process.env.ENV_FILE;
delete process.env.GEMINI_API_KEY;

/** Raw request so paths and headers reach the server untouched (no client-side normalisation). */
function request(server, { method = 'GET', path = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        let json;
        try {
          json = JSON.parse(body);
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode, headers: res.headers, body, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}
const close = (server) => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
};

describe('server (mock mode)', () => {
  let server;
  before(async () => {
    server = await listen(mockMod.createServer());
  });
  after(() => close(server));

  it('serves index.html at / with a CSP header', async () => {
    const res = await request(server, { path: '/' });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^text\/html/);
    assert.match(res.body, /<html/i);
    assert.match(res.headers['content-security-policy'], /default-src 'self'/);
    assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });

  it('serves static JS with the right content type, and HEAD without a body', async () => {
    const js = await request(server, { path: '/transcript.js' });
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /^text\/javascript/);
    const head = await request(server, { method: 'HEAD', path: '/' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
  });

  it('rejects path traversal, plain and encoded, with 404', async () => {
    for (const path of [
      '/../server.js',
      '/../package.json',
      '/%2e%2e/server.js',
      '/..%2fserver.js',
      '/%2E%2E%2Fserver.js',
      '/..%5cserver.js',
      '/foo/../../server.js',
      '/%2e%2e/%2e%2e/etc/passwd',
    ]) {
      const res = await request(server, { path });
      assert.equal(res.status, 404, `${path} -> ${res.status}`);
      assert.doesNotMatch(res.body, /createServer|"name"/, path);
    }
  });

  it('returns 404 for unknown extensions and missing files', async () => {
    for (const path of ['/mock/gemini-mock.js/../../package.json', '/notes.txt', '/index.html.map', '/missing.js', '/missing.css']) {
      assert.equal((await request(server, { path })).status, 404, path);
    }
  });

  it('GET /api/config returns the JSON config', async () => {
    const res = await request(server, { path: '/api/config' });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /application\/json/);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.json.mock, true);
    assert.equal(res.json.hasKey, true);
    assert.equal(typeof res.json.model, 'string');
  });

  it('POST /api/token returns a mock websocket URL', async () => {
    const res = await request(server, { method: 'POST', path: '/api/token' });
    assert.equal(res.status, 200);
    const port = server.address().port;
    assert.match(res.json.url, new RegExp(`^ws://127\\.0\\.0\\.1:${port}/mock-live\\?access_token=mock-`));
  });

  it('accepts a same-origin POST', async () => {
    const port = server.address().port;
    const res = await request(server, { method: 'POST', path: '/api/token', headers: { Origin: `http://127.0.0.1:${port}` } });
    assert.equal(res.status, 200);
  });

  it('GET /api/token is 405', async () => {
    const res = await request(server, { path: '/api/token' });
    assert.equal(res.status, 405);
    assert.equal(res.json.fatal, false);
  });

  it('rejects other methods on static paths with 405', async () => {
    assert.equal((await request(server, { method: 'POST', path: '/' })).status, 405);
    assert.equal((await request(server, { method: 'DELETE', path: '/index.html' })).status, 405);
  });

  it('POST /api/token with a foreign Origin is 403', async () => {
    const res = await request(server, { method: 'POST', path: '/api/token', headers: { Origin: 'http://evil.example' } });
    assert.equal(res.status, 403);
    assert.ok(res.json.error);
  });

  it('rejects a non-loopback Host header with 403 (DNS rebinding)', async () => {
    for (const path of ['/', '/api/config']) {
      const res = await request(server, { path, headers: { Host: 'evil.example' } });
      assert.equal(res.status, 403, path);
    }
    const res = await request(server, { method: 'POST', path: '/api/token', headers: { Host: 'evil.example:80' } });
    assert.equal(res.status, 403);
  });

  it('ignores x-original-host without an edge secret configured', async () => {
    const headers = { Origin: 'https://translate.example', 'X-Original-Host': 'translate.example' };
    const res = await request(server, { method: 'POST', path: '/api/token', headers });
    assert.equal(res.status, 403);
  });

  it('accepts localhost as Host', async () => {
    const res = await request(server, { path: '/api/config', headers: { Host: `localhost:${server.address().port}` } });
    assert.equal(res.status, 200);
  });

  it('malformed percent-encoding is 400', async () => {
    for (const path of ['/%E0%A4%A', '/%', '/%zz.js']) {
      const res = await request(server, { path });
      assert.equal(res.status, 400, path);
      assert.equal(res.json.fatal, false);
    }
  });
});

describe('server (no API key, not mock)', () => {
  let server;
  before(async () => {
    server = await listen(noKeyMod.createServer());
  });
  after(() => close(server));

  it('/api/config reports hasKey=false', async () => {
    const res = await request(server, { path: '/api/config' });
    assert.equal(res.json.mock, false);
    assert.equal(res.json.hasKey, false);
  });

  it('POST /api/token is a fatal 500', async () => {
    const res = await request(server, { method: 'POST', path: '/api/token' });
    assert.equal(res.status, 500);
    assert.equal(res.json.fatal, true);
    assert.match(res.json.error, /GEMINI_API_KEY/);
  });
});

describe('server (behind an edge proxy)', () => {
  let server;
  before(async () => {
    server = await listen(edgeMod.createServer());
  });
  after(() => close(server));

  it('rejects requests without the edge secret, including the static page', async () => {
    for (const path of ['/', '/api/config']) {
      assert.equal((await request(server, { path })).status, 403, path);
    }
    assert.equal((await request(server, { method: 'POST', path: '/api/token' })).status, 403);
  });

  it('rejects a wrong edge secret, shorter, longer or same length', async () => {
    for (const secret of ['nope', `${EDGE_SECRET}x`, EDGE_SECRET.replace(/.$/, 'X')]) {
      const res = await request(server, { path: '/api/config', headers: { 'X-Edge-Secret': secret } });
      assert.equal(res.status, 403, secret);
    }
  });

  it('serves requests that carry the edge secret', async () => {
    const res = await request(server, { path: '/api/config', headers: { 'X-Edge-Secret': EDGE_SECRET } });
    assert.equal(res.status, 200);
    assert.equal(res.json.mock, true);
  });

  it('uses x-original-host as the public host for the same-origin check', async () => {
    const headers = { 'X-Edge-Secret': EDGE_SECRET, 'X-Original-Host': 'translate.example', Origin: 'https://translate.example' };
    const res = await request(server, { method: 'POST', path: '/api/token', headers });
    assert.equal(res.status, 200);
    assert.match(res.json.url, /^ws:\/\/translate\.example\/mock-live/);
    const foreign = await request(server, { method: 'POST', path: '/api/token', headers: { ...headers, Origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403);
  });
});

describe('server (ENV_FILE)', () => {
  let server;
  before(async () => {
    server = await listen(envFileMod.createServer());
  });
  after(() => close(server));

  it('loads the configuration from the file ENV_FILE names', async () => {
    const res = await request(server, { path: '/api/config' });
    assert.equal(res.json.mock, false);
    assert.equal(res.json.hasKey, true);
  });
});
