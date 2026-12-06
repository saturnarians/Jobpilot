import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { emailSenderFromEnv, SmtpEmailSender, WebhookEmailSender } from '../packages/email/src/email-sender.ts';
import { renderAccountEmail } from '../packages/email/src/templates.ts';

interface Received { from: string; to: string[]; raw: string; user?: string }

/** A real SMTP server on localhost. `starttls: false` makes it advertise no encryption at all. */
async function startSmtp(options: { starttls: boolean }) {
  const received: Received[] = [];
  const server = new SMTPServer({
    authOptional: false, allowInsecureAuth: true, logger: false,
    disabledCommands: options.starttls ? [] : ['STARTTLS'],
    onAuth(auth, _session, callback) {
      if (auth.username === 'sender@gmail.example' && auth.password === 'app-password') return callback(null, { user: auth.username });
      callback(new Error('Invalid login'));
    },
    onData(stream, session, callback) {
      let raw = '';
      stream.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
      stream.on('end', () => {
        received.push({ from: String(session.envelope.mailFrom && session.envelope.mailFrom.address), to: session.envelope.rcptTo.map((r) => r.address), raw, user: String(session.user) });
        callback();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.server.address() as AddressInfo).port, received, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('templates escape HTML, link the action, and fall back to a code only without a link', () => {
  const withLink = renderAccountEmail({ template: 'jobpilot-email-verification', to: 'a@example.com', token: 'tok', link: 'https://1-2-3-4.sslip.io/verify-email#token=tok&x=<b>',
    expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString() });
  assert.equal(withLink.subject, 'Verify your JobPilot email');
  assert.match(withLink.text, /Verify my email: https:\/\/1-2-3-4\.sslip\.io\/verify-email#token=tok/);
  assert.match(withLink.html, /&amp;x=&lt;b&gt;/);
  assert.doesNotMatch(withLink.html, /<b>/);
  assert.doesNotMatch(withLink.text, /one-time code/);
  assert.match(withLink.text, /expires in about 24 hours/);
  const noLink = renderAccountEmail({ template: 'jobpilot-password-reset', to: 'a@example.com', token: 'tok-123', expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() });
  assert.match(noLink.text, /one-time code: tok-123/);
  const notice = renderAccountEmail({ template: 'jobpilot-account-exists', to: 'a@example.com', link: 'https://x.example/login' });
  assert.doesNotMatch(notice.text, /code|token/i);
});

test('SMTP sender authenticates and delivers a rendered email', async (t) => {
  const smtp = await startSmtp({ starttls: false });
  t.after(() => smtp.close());
  const sender = new SmtpEmailSender({ host: '127.0.0.1', port: smtp.port, user: 'sender@gmail.example', password: 'app-password',
    from: 'JobPilot <sender@gmail.example>', requireTls: false });
  await sender.send({ template: 'jobpilot-email-verification', to: 'new.user@example.com', token: 'abc', link: 'https://1-2-3-4.sslip.io/verify-email#token=abc',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, 'a'.repeat(64));
  assert.equal(smtp.received.length, 1);
  const message = smtp.received[0]!;
  assert.deepEqual(message.to, ['new.user@example.com']);
  assert.equal(message.from, 'sender@gmail.example');
  assert.equal(message.user, 'sender@gmail.example');
  assert.match(message.raw, /Subject: Verify your JobPilot email/);
  assert.match(message.raw, /Message-ID: <a{40}@jobpilot\.local>/i);
  assert.match(message.raw.replace(/=\r?\n/g, ''), /https:\/\/1-2-3-4\.sslip\.io\/verify-email#token=3Dabc|verify-email#token=abc/);
});

test('SMTP errors are reported without server details, and wrong credentials fail', async (t) => {
  const smtp = await startSmtp({ starttls: false });
  t.after(() => smtp.close());
  const sender = new SmtpEmailSender({ host: '127.0.0.1', port: smtp.port, user: 'sender@gmail.example', password: 'wrong', from: 'x@gmail.example', requireTls: false });
  await assert.rejects(sender.send({ template: 'jobpilot-account-exists', to: 'someone@example.com' }, 'b'.repeat(64)),
    (error: unknown) => error instanceof Error && /^SMTP delivery failed( \(SMTP \d+\))?\.$/.test(error.message) && !error.message.includes('someone@example.com'));
});

test('production refuses to send over a connection without encryption', async (t) => {
  const smtp = await startSmtp({ starttls: false });
  t.after(() => smtp.close());
  const sender = new SmtpEmailSender({ host: '127.0.0.1', port: smtp.port, user: 'sender@gmail.example', password: 'app-password', from: 'x@gmail.example', requireTls: true });
  await assert.rejects(sender.send({ template: 'jobpilot-account-exists', to: 'someone@example.com' }, 'c'.repeat(64)), /SMTP delivery failed/);
  assert.equal(smtp.received.length, 0, 'nothing (including the password) went over plaintext');
});

test('choosing the sender from the environment', () => {
  assert.equal(emailSenderFromEnv({}, false), null);
  assert.ok(emailSenderFromEnv({ EMAIL_DELIVERY_URL: 'https://hooks.example/send', EMAIL_DELIVERY_TOKEN: 't' }, true) instanceof WebhookEmailSender);
  const both = emailSenderFromEnv({ SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'u', SMTP_PASSWORD: 'p', EMAIL_FROM: 'JobPilot <u@gmail.com>',
    EMAIL_DELIVERY_URL: 'https://hooks.example/send', EMAIL_DELIVERY_TOKEN: 't' }, true);
  assert.equal(both?.kind, 'smtp', 'SMTP wins when both are set');
  assert.throws(() => emailSenderFromEnv({ SMTP_HOST: 'smtp.gmail.com' }, false), /EMAIL_FROM/);
  assert.throws(() => emailSenderFromEnv({ SMTP_HOST: 'smtp.gmail.com', EMAIL_FROM: 'a@b.c' }, true), /SMTP_USER and SMTP_PASSWORD/);
  assert.throws(() => emailSenderFromEnv({ SMTP_HOST: 'h', EMAIL_FROM: 'a@b.c', SMTP_USER: 'u', SMTP_PASSWORD: 'p', SMTP_REQUIRE_TLS: 'false' }, true), /not allowed in production/);
  assert.throws(() => emailSenderFromEnv({ SMTP_HOST: 'h', EMAIL_FROM: 'a@b.c', SMTP_PORT: 'abc' }, false), /SMTP_PORT/);
});
