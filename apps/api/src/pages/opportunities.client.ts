/** Browser script of the Opportunities page (opportunities.ts). Only `import type` works here: nothing is bundled. */
import type { Listing, Preferences } from '../../../../packages/opportunities/src/opportunity-service.ts';
import type { DraftListing } from '../../../../packages/opportunities/src/page-reader.ts';

const { byId, el, api, act, start, messageOf } = app;

const KIND_LABEL = { SCHOLARSHIP: 'Scholarship', GRANT: 'Grant', FELLOWSHIP: 'Fellowship' } as const;
const LEVEL_LABEL = { ANY: '', UNDERGRADUATE: 'Undergraduate', MASTERS: 'Master’s', PHD: 'PhD', POSTDOC: 'Postdoctoral', PROFESSIONAL: 'Professionals' } as const;
const AI_LABEL = {
  BANNED: ['AI-written text not allowed', 'down'], DISCLOSE: ['AI allowed if you say so', 'degraded'],
  ALLOWED: ['AI allowed', 'ok'], NOT_STATED: ['AI rules not stated: assume not allowed', 'degraded'],
} as const;
const FEE_LABEL = { NONE: 'No application fee', FEE: 'Application fee', UNKNOWN: 'Fee not stated' } as const;

let canShare = false;

const filters = () => {
  const params = new URLSearchParams();
  const q = byId<HTMLInputElement>('opp-search').value.trim();
  if (q) params.set('q', q);
  const kinds = [...document.querySelectorAll<HTMLInputElement>('input[name="kind"]:checked')].map((box) => box.value);
  params.set('kinds', kinds.join(','));
  const within = byId<HTMLSelectElement>('opp-within').value;
  if (within) params.set('within', within);
  if (byId<HTMLInputElement>('opp-no-fee').checked) params.set('noFee', '1');
  if (byId<HTMLInputElement>('opp-saved').checked) params.set('saved', '1');
  return params;
};

const deadlineText = (item: Listing) => {
  if (item.rolling || item.daysLeft === null) return 'No fixed deadline';
  const date = new Date(`${item.deadline}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return item.daysLeft === 0 ? `Closes today (${date})` : item.daysLeft === 1 ? `Closes tomorrow (${date})` : `Closes ${date}, in ${item.daysLeft} days`;
};

function card(item: Listing): HTMLLIElement {
  const [aiText, aiLevel] = AI_LABEL[item.aiPolicy];
  const save = el('button', item.saved ? 'Saved' : 'Save', { type: 'button', class: 'secondary', 'aria-pressed': String(item.saved) });
  const note = el('span', '', { role: 'status', class: 'muted' });
  save.addEventListener('click', () => void act(save, note, 'Saving…', async () => {
    const next = save.getAttribute('aria-pressed') !== 'true';
    await api(`/api/v1/opportunities/${item.id}/save`, next ? 'PUT' : 'DELETE');
    save.setAttribute('aria-pressed', String(next));
    save.textContent = next ? 'Saved' : 'Save';
    return '';
  }));
  const meta = [KIND_LABEL[item.kind], LEVEL_LABEL[item.level], item.amount, item.countries].filter(Boolean).join(' · ');
  const urgent = item.daysLeft !== null && item.daysLeft <= 7;
  const parts: Node[] = [
    el('h3', item.title), el('p', `${item.provider}${meta ? ` · ${meta}` : ''}`, { class: 'muted' }),
    el('p', deadlineText(item), { class: urgent ? 'deadline urgent' : 'deadline' }),
    el('p', [el('span', aiText, { class: `badge level-${aiLevel}` }), ' ', el('span', FEE_LABEL[item.applicationFee], { class: 'chip' }), item.shared ? '' : el('span', ' Added by you', { class: 'muted' })]),
  ];
  if (item.summary) parts.push(el('p', item.summary));
  if (item.requirements.length) {
    parts.push(el('h4', 'What you need to send'), el('ul', item.requirements.map((requirement) => el('li', requirement)), { class: 'checklist' }));
  }
  const official = el('a', 'Open the official page', { href: item.officialUrl, class: 'button', rel: 'noopener noreferrer', target: '_blank' });
  const actions = el('p', [official, ' ', save], { class: 'actions' });
  if (!item.shared || canShare) {
    const remove = el('button', 'Remove', { type: 'button', class: 'link' });
    remove.addEventListener('click', () => void act(remove, note, 'Removing…', async () => {
      await api(`/api/v1/opportunities/${item.id}`, 'DELETE');
      remove.closest('li')?.remove();
      return '';
    }));
    actions.append(' ', remove);
  }
  actions.append(' ', note);
  parts.push(actions);
  return el('li', parts, { class: 'panel opportunity' });
}

async function load(): Promise<void> {
  const result = await api<{ data: Listing[]; canShare: boolean }>(`/api/v1/opportunities?${filters()}`);
  canShare = result.canShare;
  byId('add-share-row').hidden = !canShare;
  byId('opp-list').replaceChildren(...result.data.map(card));
  byId('opp-empty').hidden = result.data.length > 0;
  byId('opp-count').textContent = `${result.data.length} open ${result.data.length === 1 ? 'opportunity' : 'opportunities'}`;
}

let timer: ReturnType<typeof setTimeout> | undefined;
const reload = () => { clearTimeout(timer); timer = setTimeout(() => { load().catch((error) => { byId('opp-count').textContent = messageOf(error); }); }, 250); };
byId('filters').addEventListener('input', reload);
byId('filters').addEventListener('submit', (event) => event.preventDefault());

byId('opp-save-prefs').addEventListener('click', (event) => void act(event.currentTarget as HTMLButtonElement, byId('prefs-note'), 'Saving…', async () => {
  const kinds = [...document.querySelectorAll<HTMLInputElement>('input[name="kind"]:checked')].map((box) => box.value);
  await api('/api/v1/opportunities/preferences', 'PUT', { kinds, noFeeOnly: byId<HTMLInputElement>('opp-no-fee').checked, warnDays: Number(byId<HTMLSelectElement>('opp-warn').value) });
  return 'Saved as your defaults.';
}));
byId('opp-warn').addEventListener('change', () => byId('opp-save-prefs').click());

// Adding a program: read the official page, let the user check every field, then save.
const form = byId<HTMLFormElement>('add-form');
const field = <T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id: string) => byId<T>(id);
let readUrl = '';
function fill(draft: DraftListing) {
  readUrl = draft.officialUrl;
  field<HTMLInputElement>('add-title-input').value = draft.title;
  field<HTMLInputElement>('add-provider').value = draft.provider;
  field<HTMLSelectElement>('add-kind').value = draft.kind;
  field<HTMLSelectElement>('add-level').value = draft.level;
  field<HTMLInputElement>('add-deadline').value = draft.deadline ?? '';
  field<HTMLInputElement>('add-rolling').checked = draft.rolling;
  field<HTMLInputElement>('add-amount').value = draft.amount ?? '';
  field<HTMLInputElement>('add-countries').value = draft.countries ?? '';
  field<HTMLSelectElement>('add-fee').value = draft.applicationFee;
  field<HTMLSelectElement>('add-ai').value = draft.aiPolicy;
  field<HTMLTextAreaElement>('add-requirements').value = draft.requirements.join('\n');
  field<HTMLTextAreaElement>('add-summary').value = draft.summary ?? '';
  const notes: string[] = [];
  if (draft.deadlineCheck) {
    const long = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    notes.push(`Check the deadline: the page says ${draft.deadlineCheck.written}, which could be ${long(draft.deadlineCheck.read)} or ${long(draft.deadlineCheck.other)}. We filled in ${long(draft.deadlineCheck.read)}.`);
  }
  if (draft.missing.length) notes.push(`Check the page for ${draft.missing.join('; ')}.`);
  const missing = byId('add-missing');
  missing.hidden = notes.length === 0;
  missing.textContent = notes.join(' ');
  form.hidden = false;
  field<HTMLInputElement>('add-title-input').focus();
}
byId('read-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const button = byId<HTMLButtonElement>('read-form').querySelector('button')!;
  void act(button, byId('read-note'), 'Reading the page…', async () => {
    fill((await api<{ data: DraftListing }>('/api/v1/opportunities/read', 'POST', { url: byId<HTMLInputElement>('read-url').value })).data);
    return 'Check each detail against the page, then save.';
  });
});
byId('add-rolling').addEventListener('change', () => { field<HTMLInputElement>('add-deadline').disabled = field<HTMLInputElement>('add-rolling').checked; });
byId('add-cancel').addEventListener('click', () => { form.hidden = true; form.reset(); byId('read-note').textContent = ''; });
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void act(byId<HTMLButtonElement>('add-save'), byId('add-note'), 'Saving…', async () => {
    const rolling = field<HTMLInputElement>('add-rolling').checked;
    await api('/api/v1/opportunities', 'POST', {
      officialUrl: readUrl, title: field('add-title-input').value, provider: field('add-provider').value, kind: field('add-kind').value,
      level: field('add-level').value, rolling, ...(rolling ? {} : { deadline: field('add-deadline').value }),
      amount: field('add-amount').value, countries: field('add-countries').value, applicationFee: field('add-fee').value, aiPolicy: field('add-ai').value,
      requirements: field('add-requirements').value.split('\n').map((line) => line.trim()).filter(Boolean),
      summary: field('add-summary').value, share: byId<HTMLInputElement>('add-share').checked,
    });
    form.hidden = true; form.reset(); byId('read-note').textContent = '';
    await load();
    return 'Saved.';
  });
});

void start(async () => {
  const preferences = (await api<{ data: Preferences }>('/api/v1/opportunities/preferences')).data;
  for (const box of document.querySelectorAll<HTMLInputElement>('input[name="kind"]')) box.checked = preferences.kinds.includes(box.value as Listing['kind']);
  byId<HTMLInputElement>('opp-no-fee').checked = preferences.noFeeOnly;
  const warn = byId<HTMLSelectElement>('opp-warn');
  if (![...warn.options].some((option) => option.value === String(preferences.warnDays))) warn.add(new Option(`${preferences.warnDays} days before`, String(preferences.warnDays)));
  warn.value = String(preferences.warnDays);
  const within = new URLSearchParams(location.search).get('within');
  if (within) byId<HTMLSelectElement>('opp-within').value = within;
  if (new URLSearchParams(location.search).get('saved') === '1') byId<HTMLInputElement>('opp-saved').checked = true;
  await load();
});
