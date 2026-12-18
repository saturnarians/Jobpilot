import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchPublicJobPage } from '../packages/extraction/src/public-job-fetch.ts';
import { extractJobPostingFromHtml } from '../packages/extraction/src/job-posting-extractor.ts';

test('hermetic HTTPS adapter acceptance', async (t) => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-https-'));
  let server: Server | undefined;
  let requestCount = 0;

  try {
    // A short-lived local CA certificate keeps TLS verification real without internet access.
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(directory, 'key.pem'),
      '-out', join(directory, 'cert.pem'),
      '-days', '1',
      '-subj', '/CN=jobs.example.org',
      '-addext', 'subjectAltName=DNS:jobs.example.org',
    ], { stdio: 'ignore' });

    const certificate = readFileSync(join(directory, 'cert.pem'), 'utf8');
    const privateKey = readFileSync(join(directory, 'key.pem'), 'utf8');
    server = createHttpsServer({ key: privateKey, cert: certificate }, (request, response) => {
      requestCount++;
      if (request.url === '/redirect') {
        response.writeHead(302, { location: '/posting' });
        response.end();
        return;
      }
      if (request.url === '/redirect-loop') {
        response.writeHead(302, { location: '/redirect-loop' });
        response.end();
        return;
      }
      if (request.url === '/redirect-private') {
        response.writeHead(302, { location: 'http://127.0.0.1/private' });
        response.end();
        return;
      }
      if (request.url === '/posting') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'JobPosting',
          title: 'Hermetic Platform Engineer',
          hiringOrganization: { '@type': 'Organization', name: 'Local Fixture Labs' },
          description: 'Build reliable services in a hermetic HTTPS test.',
        })}</script></head><body>Fixture job</body></html>`);
        return;
      }
      if (request.url === '/large') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.write('x'.repeat(512));
        response.end();
        return;
      }
      if (request.url === '/slow') {
        setTimeout(() => {
          if (!response.destroyed) response.end('<html><title>Slow</title></html>');
        }, 250);
        return;
      }
      if (request.url === '/wrong-type') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      response.writeHead(404, { 'content-type': 'text/html' });
      response.end('<html><title>Not found</title></html>');
    });

    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Local HTTPS server did not bind to a TCP port.');

    const transport = {
      port: address.port,
      ca: certificate,
      connectAddress: '127.0.0.1' as const,
      requestTimeoutMs: 80,
      maxResponseBytes: 2_048,
    };
    const fetch = (path: string, overrides: Partial<typeof transport> = {}) =>
      fetchPublicJobPage(`https://jobs.example.org${path}`, {
        // URL policy still sees a public address; only the test socket is routed to loopback.
        resolvePublicIpv4: async (host) => {
          assert.equal(host, 'jobs.example.org');
          return '93.184.216.34';
        },
        testTransport: { ...transport, ...overrides },
      });

    await t.test('test-only loopback transport is unavailable outside test mode', async () => {
      process.env.NODE_ENV = 'production';
      await assert.rejects(fetch('/posting'), /only available in test mode/i);
      process.env.NODE_ENV = 'test';
    });

    await t.test('uses the real Node HTTPS client, verifies TLS, follows redirects and extracts JSON-LD', async () => {
      const page = await fetch('/redirect');
      assert.equal(page.finalUrl, 'https://jobs.example.org/posting');
      const extracted = await extractJobPostingFromHtml(page.html, 'https://jobs.example.org/redirect', page.finalUrl);
      assert.equal(extracted.method, 'JSON_LD');
      assert.equal(extracted.job.title, 'Hermetic Platform Engineer');
      assert.equal(extracted.job.company, 'Local Fixture Labs');
    });

    await t.test('rejects a certificate that is not signed by the configured test CA', async () => {
      await assert.rejects(fetch('/posting', { ca: '-----BEGIN CERTIFICATE-----\\ninvalid\\n-----END CERTIFICATE-----' }));
    });

    await t.test('rejects DNS rebinding between validation and the pinned connection', async () => {
      let resolutions = 0;
      const requestsBefore = requestCount;
      await assert.rejects(fetchPublicJobPage('https://jobs.example.org/posting', {
        resolvePublicIpv4: async (host) => {
          assert.equal(host, 'jobs.example.org');
          return ++resolutions === 1 ? '93.184.216.34' : '10.0.0.8';
        },
        testTransport: transport,
      }), /restricted network address/i);
      assert.equal(resolutions, 2);
      assert.equal(requestCount, requestsBefore, 'the HTTPS adapter must not connect after a private DNS answer');
    });

    await t.test('rejects unsafe redirects before opening a second connection', async () => {
      await assert.rejects(fetch('/redirect-private'), /redirected to an unsupported address/i);
    });

    await t.test('rejects redirect loops at the configured redirect bound', async () => {
      await assert.rejects(fetch('/redirect-loop'), /redirected too many times/i);
    });

    await t.test('rejects non-HTML responses', async () => {
      await assert.rejects(fetch('/wrong-type'), /supported HTML job page/i);
    });

    await t.test('enforces the streamed response byte limit', async () => {
      await assert.rejects(fetch('/large', { maxResponseBytes: 128 }), /maximum response size/i);
    });

    await t.test('enforces the request timeout', async () => {
      await assert.rejects(fetch('/slow'), /request timed out/i);
      await delay(270); // Let the server-side delayed fixture finish before teardown.
    });
  } finally {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
