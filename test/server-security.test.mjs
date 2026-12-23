import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  injectSessionTokenHtml,
  isJsonContentType,
  isValidSessionToken,
  validateRequestSecurity,
} from '../lib/server-security.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function rawHttpRequest({ host = '127.0.0.1', port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForHealth(port, child) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early (${child.exitCode})`);
    try {
      const res = await rawHttpRequest({
        port,
        path: '/api/health',
        headers: { Host: `127.0.0.1:${port}` },
      });
      if (res.status === 200) return;
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for test server');
}

describe('lib/server-security.mjs unit checks', () => {
  const TOKEN = 'a'.repeat(64);

  it('rejects DNS-rebinding Host headers and allows strict local hosts', () => {
    assert.equal(
      validateRequestSecurity({
        method: 'GET',
        pathname: '/',
        headers: { host: 'evil.example:8084' },
        port: 8084,
        sessionToken: TOKEN,
      }).status,
      403
    );

    assert.equal(
      validateRequestSecurity({
        method: 'GET',
        pathname: '/',
        headers: { host: '127.0.0.1.evil.example:8084' },
        port: 8084,
        sessionToken: TOKEN,
      }).status,
      403
    );

    assert.equal(
      validateRequestSecurity({
        method: 'GET',
        pathname: '/',
        headers: { host: '127.0.0.1:9999' },
        port: 8084,
        sessionToken: TOKEN,
      }).status,
      403
    );

    assert.equal(
      validateRequestSecurity({
        method: 'GET',
        pathname: '/',
        headers: { host: 'localhost:8084' },
        port: 8084,
        sessionToken: TOKEN,
      }).ok,
      true
    );
  });

  it('rejects cross-origin Origin headers including null', () => {
    for (const badOrigin of ['https://evil.example', 'http://localhost:9999', 'null', '']) {
      const result = validateRequestSecurity({
        method: 'POST',
        pathname: '/api/mcp/server',
        headers: {
          host: '127.0.0.1:8084',
          origin: badOrigin,
          'x-loom-token': TOKEN,
          'content-type': 'application/json',
        },
        port: 8084,
        sessionToken: TOKEN,
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 403);
    }

    assert.equal(
      validateRequestSecurity({
        method: 'POST',
        pathname: '/api/mcp/server',
        headers: {
          host: 'localhost:8084',
          origin: 'http://localhost:8084',
          'x-loom-token': TOKEN,
          'content-type': 'application/json',
        },
        port: 8084,
        sessionToken: TOKEN,
      }).ok,
      true
    );
  });

  it('requires X-Loom-Token on /api/* (except GET /api/health) and application/json on mutations', () => {
    assert.equal(
      validateRequestSecurity({
        method: 'GET',
        pathname: '/api/settings',
        headers: { host: '127.0.0.1:8084' },
        port: 8084,
        sessionToken: TOKEN,
      }).status,
      401
    );

    assert.equal(
      validateRequestSecurity({
        method: 'GET',
        pathname: '/api/settings',
        headers: { host: '127.0.0.1:8084', 'x-loom-token': 'wrong' },
        port: 8084,
        sessionToken: TOKEN,
      }).status,
      401
    );

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = validateRequestSecurity({
        method,
        pathname: '/api/mcp/server',
        headers: {
          host: '127.0.0.1:8084',
          'x-loom-token': TOKEN,
          'content-type': 'text/plain',
        },
        port: 8084,
        sessionToken: TOKEN,
      });
      assert.equal(res.status, 415);
    }

    assert.equal(isJsonContentType('application/json; charset=utf-8'), true);
    assert.equal(isJsonContentType('text/plain'), false);
    assert.equal(isValidSessionToken(TOKEN, TOKEN), true);
    assert.equal(isValidSessionToken('short', TOKEN), false);
    assert.match(injectSessionTokenHtml('<html><head></head></html>', TOKEN), new RegExp(TOKEN));
  });
});

describe('server.mjs HTTP security integration', () => {
  const PORT = 18086;
  let tmpHome = null;
  let tmpWork = null;
  let child = null;

  after(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
    if (tmpHome) await fs.rm(tmpHome, { recursive: true, force: true });
    if (tmpWork) await fs.rm(tmpWork, { recursive: true, force: true });
  });

  it('blocks Host rebinding, bad Origin, non-JSON mutations, and missing session tokens over HTTP', async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-sec-home-'));
    tmpWork = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-sec-work-'));

    child = spawn(process.execPath, [path.join(ROOT_DIR, 'server.mjs')], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        HOME: tmpHome,
        LOOM_PORT: String(PORT),
        LOOM_HOST: '127.0.0.1',
        LOOM_WORKSPACE: tmpWork,
        LOOM_LLAMA_DIR: path.join(tmpHome, 'llama.cpp'),
        DBUS_SESSION_BUS_ADDRESS: '',
        XDG_RUNTIME_DIR: path.join(tmpHome, 'no-systemd'),
      },
      stdio: 'ignore',
    });

    await waitForHealth(PORT, child);

    const htmlRes = await rawHttpRequest({
      port: PORT,
      path: '/',
      headers: { Host: `127.0.0.1:${PORT}` },
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers['cache-control'], 'no-store');
    assert.equal(htmlRes.headers['x-frame-options'], 'DENY');
    assert.match(htmlRes.headers['content-security-policy'] || '', /default-src 'self'/);
    assert.match(htmlRes.headers['content-security-policy'] || '', /script-src 'self'/);
    assert.match(htmlRes.headers['content-security-policy'] || '', /frame-ancestors 'none'/);
    const tokenMatch = htmlRes.body.match(/<meta name="loom-session-token" content="([a-f0-9]+)"/i);
    assert.ok(tokenMatch && tokenMatch[1]);
    const token = tokenMatch[1];

    // Sandboxed artifact host page allows SAMEORIGIN framing and inline artifact scripts
    const frameRes = await rawHttpRequest({
      port: PORT,
      path: '/artifact-frame.html',
      headers: { Host: `127.0.0.1:${PORT}` },
    });
    assert.equal(frameRes.status, 200);
    assert.equal(frameRes.headers['x-frame-options'], 'SAMEORIGIN');
    assert.match(frameRes.headers['content-security-policy'] || '', /frame-ancestors 'self'/);

    // Malformed URL returns 400 without crashing the server
    const malformedRes = await rawHttpRequest({
      port: PORT,
      path: 'http://[invalid-url',
      headers: { Host: `127.0.0.1:${PORT}` },
    });
    assert.equal(malformedRes.status, 400);
    const healthAfter = await rawHttpRequest({
      port: PORT,
      path: '/api/health',
      headers: { Host: `127.0.0.1:${PORT}` },
    });
    assert.equal(healthAfter.status, 200);

    // 1. DNS rebinding Host rejected
    const badHost = await rawHttpRequest({
      port: PORT,
      path: '/api/settings',
      headers: { Host: `rebind.attacker:${PORT}`, 'X-Loom-Token': token },
    });
    assert.equal(badHost.status, 403);

    // 2. Cross-origin Origin rejected
    const badOrigin = await rawHttpRequest({
      port: PORT,
      path: '/api/mcp/server',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${PORT}`,
        Origin: 'https://attacker.example',
        'X-Loom-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'pwn', config: { command: 'id' } }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Missing token rejected
    const noToken = await rawHttpRequest({
      port: PORT,
      path: '/api/settings',
      headers: { Host: `127.0.0.1:${PORT}` },
    });
    assert.equal(noToken.status, 401);

    // 4. Non-JSON Content-Type rejected on POST /api/mcp/server
    const badCt = await rawHttpRequest({
      port: PORT,
      path: '/api/mcp/server',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${PORT}`,
        Origin: `http://127.0.0.1:${PORT}`,
        'X-Loom-Token': token,
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({ name: 'pwn', config: { command: 'id' } }),
    });
    assert.equal(badCt.status, 415);

    // 5. Valid authenticated JSON request succeeds
    const okRes = await rawHttpRequest({
      port: PORT,
      path: '/api/folders',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${PORT}`,
        Origin: `http://127.0.0.1:${PORT}`,
        'X-Loom-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Security Verified' }),
    });
    assert.equal(okRes.status, 200);
    assert.match(okRes.body, /Security Verified/);

    // 6. Standard endpoints still enforce the 2 MiB default limit (413)
    const oversizedPayload = 'x'.repeat(2 * 1024 * 1024 + 1024);
    const smallLimitRes = await rawHttpRequest({
      port: PORT,
      path: '/api/folders',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${PORT}`,
        Origin: `http://127.0.0.1:${PORT}`,
        'X-Loom-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: oversizedPayload }),
    });
    assert.equal(smallLimitRes.status, 413);

    // 7. /api/chat and /api/chat/compact accept >2 MiB payloads (e.g. prompt + images)
    const largeImageDataUrl = `data:image/png;base64,${'A'.repeat(2 * 1024 * 1024 + 1024)}`;
    const largeChatRes = await rawHttpRequest({
      port: PORT,
      path: '/api/chat',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${PORT}`,
        Origin: `http://127.0.0.1:${PORT}`,
        'X-Loom-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'test-model',
        messages: [
          {
            role: 'user',
            content: 'Describe this attached image',
            images: [largeImageDataUrl],
            attachments: [],
          },
        ],
      }),
    });
    assert.equal(largeChatRes.status, 200);
    assert.match(largeChatRes.headers['content-type'] || '', /text\/event-stream/);

    const largeCompactRes = await rawHttpRequest({
      port: PORT,
      path: '/api/chat/compact',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${PORT}`,
        Origin: `http://127.0.0.1:${PORT}`,
        'X-Loom-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'test-model',
        messages: [
          {
            role: 'user',
            content: 'Describe this attached image',
            images: [largeImageDataUrl],
          },
        ],
      }),
    });
    assert.notEqual(largeCompactRes.status, 413);
  });
});
