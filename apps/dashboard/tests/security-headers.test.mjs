import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { securityHeaders } from '../security-headers.mjs';

test('dashboard security headers protect framing, MIME and HTTPS without affecting subdomains', () => {
  const headers = Object.fromEntries(securityHeaders.map(({ key, value }) => [key.toLowerCase(), value]));
  assert.equal(headers['strict-transport-security'], 'max-age=31536000');
  assert.match(headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.match(headers['content-security-policy'], /object-src 'none'/);
  assert.match(headers['content-security-policy'], /base-uri 'self'/);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(headers['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.equal(Object.keys(headers).length, securityHeaders.length);
});

test('Next applies these headers to every dashboard route and hides its framework header', async () => {
  const config = await readFile(new URL('../next.config.ts', import.meta.url), 'utf8');
  assert.match(config, /poweredByHeader:\s*false/);
  assert.match(config, /source:\s*"\/:path\*",\s*headers:\s*securityHeaders/);
});
