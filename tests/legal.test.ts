import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../packages/legal/src/markdown.ts';
import { LEGAL_VERSION, processorsFromEnv, readOperator, renderLegal } from '../packages/legal/src/legal.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { startApi } from './support/start-api.ts';

const OPERATOR = { JOBPILOT_OPERATOR_NAME: 'Ada Labs Ltd', JOBPILOT_PRIVACY_EMAIL: 'privacy@ada.example' };

test('markdown: headings with anchors, lists, emphasis, safe links only; raw HTML is shown, not run', () => {
  const html = renderMarkdown('# Title\n\n## Your rights\n\nSome **bold** and _soft_ text with a [link](https://ndpc.gov.ng) and [mail](mailto:a@b.co).\n\n- one\n- two\n  continued\n\n<script>alert(1)</script> [bad](javascript:alert(1))');
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<h2 id="your-rights">Your rights<\/h2>/);
  assert.match(html, /<strong>bold<\/strong> and <em>soft<\/em>/);
  assert.match(html, /<a href="https:\/\/ndpc.gov.ng" rel="noopener noreferrer">link<\/a>/);
  assert.match(html, /<a href="mailto:a@b.co">mail<\/a>/);
  assert.match(html, /<ul><li>one<\/li><li>two continued<\/li><\/ul>/);
  assert.ok(!html.includes('<script>') && html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('href="javascript'), 'javascript: links stay plain text');
});

test('the outside services listed follow the configuration exactly', () => {
  const minimal = processorsFromEnv({}).join('\n');
  assert.match(minimal, /Hosting/); assert.match(minimal, /Encrypted backups/); assert.match(minimal, /Employers and job sites/);
  for (const absent of ['OpenAI', 'Gemini', 'Paystack', 'Sign in with Google', 'Tavily', 'Error reports', 'Email']) assert.ok(!minimal.includes(absent), absent);

  const full = processorsFromEnv({ JOBPILOT_LLM_PROVIDER: 'openai', SMTP_HOST: 'smtp-relay.brevo.com', GOOGLE_OAUTH_CLIENT_ID: 'x', PAYSTACK_SECRET_KEY: 'sk',
    JOBPILOT_SEARCH_PROVIDER: 'tavily', SENTRY_DSN: 'https://key@o1.ingest.sentry.io/2' }).join('\n');
  for (const present of ['OpenAI', 'smtp-relay.brevo.com', 'Sign in with Google', 'Paystack', 'Tavily', 'o1.ingest.sentry.io']) assert.ok(full.includes(present), present);
  assert.ok(!full.includes('key@'), 'no DSN secret in the policy');
  assert.match(processorsFromEnv({ JOBPILOT_LLM_PROVIDER: 'ollama' }).join('\n'), /nothing is sent to an outside AI company/);
  const own = processorsFromEnv({ JOBPILOT_LLM_PROVIDER: 'ollama', JOBPILOT_OWN_AI_KEYS: 'true' }).join('\n');
  assert.match(own, /Your own AI provider:.*under your own account/, 'users who add their own key are told who receives their data');
  assert.match(processorsFromEnv({ JOBPILOT_LLM_PROVIDER: 'openai-compatible', JOBPILOT_LLM_BASE_URL: 'https://api.groq.com/openai/v1' }).join('\n'), /api\.groq\.com/);
  const staged = processorsFromEnv({ JOBPILOT_LLM_PROVIDER: 'ollama', JOBPILOT_LLM_TAILOR_PROVIDER: 'openai-compatible', JOBPILOT_LLM_TAILOR_BASE_URL: 'https://openrouter.ai/api/v1',
    JOBPILOT_FIRECRAWL_API_KEY: 'fc-secret' }).join('\n');
  assert.match(staged, /cover letter writing:\*\* openrouter\.ai/);
  assert.doesNotMatch(staged, /nothing is sent to an outside AI company|fc-secret/);
  assert.match(staged, /Firecrawl/);
});

test('documents never promise less automation than the server does', () => {
  const off = renderLegal('privacy', OPERATOR).html;
  assert.match(off, /never fills these or equal-opportunity questions/);
  assert.match(off, /always stops before the submit button/);
  const on = renderLegal('privacy', { ...OPERATOR, JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: 'k', JOBPILOT_AUTOPILOT_SUBMIT: 'true' }).html;
  assert.match(on, /can be filled with answers you have saved yourself/);
  assert.match(on, /submission is switched on/);
  assert.doesNotMatch(on, /without you reading them/);
  assert.match(renderLegal('terms', { ...OPERATOR, JOBPILOT_AUTOPILOT_SUBMIT: 'true' }).html, /submission is switched on/);
  assert.match(renderLegal('terms', { ...OPERATOR, JOBPILOT_AUTOPILOT_SUBMIT: 'true', JOBPILOT_AUTOPILOT_SUBMIT_AI_ANSWERS: 'true' }).html,
    /answers JobPilot drafted from your confirmed facts may be sent without you reading them first/);
});

test('operator details: filled in, or a visible notice; no unfilled placeholders either way', () => {
  for (const env of [OPERATOR, {}]) for (const name of ['privacy', 'terms'] as const) {
    const { html } = renderLegal(name, env);
    assert.ok(!/\{\{|\}\}/.test(html), `${name}: a placeholder was left`);
  }
  const filled = renderLegal('privacy', { ...OPERATOR, JOBPILOT_DPO_EMAIL: 'dpo@ada.example', JOBPILOT_OPERATOR_ADDRESS: '1 Marina, Lagos' }).html;
  assert.match(filled, /run by Ada Labs Ltd/);
  assert.match(filled, /href="mailto:privacy@ada.example"/);
  assert.match(filled, /Postal address: 1 Marina, Lagos/);
  assert.match(filled, /href="mailto:dpo@ada.example"/);
  assert.ok(!filled.includes('class="notice"'));
  assert.match(renderLegal('privacy', {}).html, /has not yet filled in their name/);
  assert.ok(!renderLegal('privacy', {}).html.includes('mailto:the'), 'no broken mailto when unset');
  assert.match(renderLegal('terms', { ...OPERATOR, JOBPILOT_LEGAL_JURISDICTION: 'the Federal Capital Territory, Abuja' }).html, /courts of the Federal Capital Territory, Abuja/);
  assert.match(renderLegal('privacy', { ...OPERATOR, JOBPILOT_SEARCH_CHAT_RETENTION_DAYS: '14', BACKUP_KEEP_MONTHLY: '3' }).html, /14 days after the chat.*up to 3 months|up to 3 months[\s\S]*14 days after/s);
  assert.throws(() => readOperator({ JOBPILOT_PRIVACY_EMAIL: 'not-an-email' }), /email address/);
});

test('sign-up records which terms version was accepted', async () => {
  const store = new SqliteStore(':memory:');
  const { userId } = await new AuthService(store).register('terms@example.com', 'correct horse battery staple');
  const row = await store.queryOne<{ version: string; at: string; created: string }>('SELECT terms_version AS version, terms_accepted_at AS at, created_at AS created FROM users WHERE id = $1', [userId]);
  assert.deepEqual([row?.version, row?.at], [LEGAL_VERSION, row?.created]);
});

test('API: /privacy and /terms are public; every page links to them; sign-up says what you agree to', async (t) => {
  const api = await startApi(OPERATOR);
  t.after(() => api.stop());
  for (const path of ['/privacy', '/terms']) {
    const response = await fetch(`${api.base}${path}`);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.match(html, /Ada Labs Ltd/);
    assert.match(html, /<title>JobPilot · (Privacy policy|Terms of use)<\/title>/);
  }
  const signup = await (await fetch(`${api.base}/signup`)).text();
  assert.match(signup, /By creating an account you agree to the <a href="\/terms">terms of use<\/a> and the <a href="\/privacy">privacy policy<\/a>/);
  assert.match(signup, /<footer class="site-footer"><a href="\/privacy">Privacy<\/a> · <a href="\/terms">Terms<\/a><\/footer>/);
});
