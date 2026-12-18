/** Browser script of the Connections page (account.ts). Only `import type` works here: nothing is bundled. */
import type { ApiTokenSummary } from '../../../../packages/identity/src/api-token-service.ts';

/** GET /api/v1/telegram. */
interface TelegramState { available: boolean; linked: boolean; linkedAt: string | null; sendScreenshots: boolean }

const { byId, el, api, act, start, day } = app;
const SCOPE_LABEL: Record<ApiTokenSummary['scopes'][number], string> = { 'jobs:read': 'search jobs', 'applications:read': 'see applications', 'applications:write': 'send job links' };
const SCOPES = [['scope-jobs', 'jobs:read'], ['scope-read', 'applications:read'], ['scope-write', 'applications:write']] as const;
const [link, unlink, create] = [byId<HTMLButtonElement>('telegram-link'), byId<HTMLButtonElement>('telegram-unlink'), byId<HTMLButtonElement>('token-create')];
const [telegramNote, tokenNote] = [byId('telegram-note'), byId('token-note')];

async function loadTelegram() {
  const { data } = await api<{ data: TelegramState }>('/api/v1/telegram');
  byId('telegram').hidden = !data.available && !data.linked;
  byId('telegram-state').textContent = data.linked ? `Linked since ${day(data.linkedAt)}. Screenshots ${data.sendScreenshots ? 'on' : 'off'} (change with /screenshots in the chat).` : 'Not linked.';
  link.hidden = !data.available;
  link.textContent = data.linked ? 'Link a different chat' : 'Link Telegram';
  unlink.hidden = !data.linked;
}
link.addEventListener('click', () => void act(link, telegramNote, 'Creating a code…', async () => {
  const { data } = await api<{ data: { code: string; deepLink: string | null } }>('/api/v1/telegram/link-code', 'POST', {});
  const bot = byId<HTMLAnchorElement>('telegram-deeplink');
  byId('telegram-command').textContent = `/link ${data.code}`;
  bot.hidden = !data.deepLink;
  if (data.deepLink) bot.href = data.deepLink;
  byId('telegram-code').hidden = false;
  return '';
}));
unlink.addEventListener('click', () => void act(unlink, telegramNote, 'Unlinking…', async () => {
  await api('/api/v1/telegram/link', 'DELETE');
  await loadTelegram();
  return 'Telegram unlinked.';
}));

async function loadTokens() {
  const { data } = await api<{ data: ApiTokenSummary[] }>('/api/v1/api-tokens');
  byId('token-empty').hidden = data.length > 0;
  byId('token-list').replaceChildren(...data.map((token) => {
    const used = token.lastUsedAt ? ` · last used ${day(token.lastUsedAt)}` : '';
    const about = el('div', [el('strong', token.name), el('p', `Can ${token.scopes.map((scope) => SCOPE_LABEL[scope]).join(', ')} · ${token.revokedAt ? 'revoked' : `expires ${day(token.expiresAt)}`}${used}`, { class: 'muted' })]);
    if (token.revokedAt) return el('li', about, { class: 'split' });
    const revoke = el('button', 'Revoke', { type: 'button', class: 'secondary', 'aria-label': `Revoke ${token.name}` });
    revoke.addEventListener('click', () => void act(revoke, tokenNote, 'Revoking…', async () => { await api(`/api/v1/api-tokens/${token.id}`, 'DELETE'); await loadTokens(); return `${token.name} was revoked.`; }));
    return el('li', [about, revoke], { class: 'split' });
  }));
}
create.addEventListener('click', () => void act(create, tokenNote, 'Creating…', async () => {
  const name = byId<HTMLInputElement>('token-name');
  const scopes = SCOPES.filter(([id]) => byId<HTMLInputElement>(id).checked).map(([, scope]) => scope);
  const { data } = await api<{ data: { token: string } }>('/api/v1/api-tokens', 'POST', { name: name.value, scopes });
  byId('token-value').textContent = data.token;
  byId('token-new').hidden = false;
  name.value = '';
  await loadTokens();
  return 'Token created.';
}));

void start(async () => { await Promise.all([loadTelegram(), loadTokens()]); });
