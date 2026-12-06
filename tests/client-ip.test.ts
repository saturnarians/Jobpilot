import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { clientIp } from '../apps/api/src/http/client-ip.ts';

const request = (remoteAddress: string, forwardedFor?: string) =>
  ({ socket: { remoteAddress }, headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor } }) as unknown as IncomingMessage;

test('without trust, the header is ignored', () => {
  assert.equal(clientIp(request('172.18.0.5', '203.0.113.9'), false), '172.18.0.5');
});

test('behind a trusted local proxy, the last forwarded hop is the client', () => {
  assert.equal(clientIp(request('172.18.0.5', '203.0.113.9'), true), '203.0.113.9');
  // A client-supplied value on the left cannot choose the key.
  assert.equal(clientIp(request('::ffff:172.18.0.5', '1.1.1.1, 203.0.113.9'), true), '203.0.113.9');
  assert.equal(clientIp(request('127.0.0.1', '2001:db8::1'), true), '2001:db8::1');
});

test('a direct internet connection cannot spoof its address with the header', () => {
  assert.equal(clientIp(request('198.51.100.7', '10.0.0.1'), true), '198.51.100.7');
});

test('garbage or missing headers fall back to the connection address', () => {
  assert.equal(clientIp(request('10.0.0.2', 'not-an-ip'), true), '10.0.0.2');
  assert.equal(clientIp(request('10.0.0.2'), true), '10.0.0.2');
});
