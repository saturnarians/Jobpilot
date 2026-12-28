/** Browser script of the jobs page (jobs.ts). Only `import type` works here: nothing is bundled. */
import type { PassResult, PIPELINE_CONSENT, QueueStatus, Recommendation, SavedSearch } from '../../../../packages/scoring/src/scoring-service.ts';

interface Fit { score: number; method: 'AI' | 'RULES'; reasons: string[] }
interface Pay { payMin?: number | null; payMax?: number | null; payCurrency?: string | null; payPeriod?: keyof typeof PER | null; paySource?: string | null }
/** A job of either list. Matched jobs come without description and pay; those are fetched when one is opened. */
interface Job extends Pay {
  id: string; title: string; company: string; location: string | null; placeUnclear?: boolean; workMode: string | null; applyUrl: string | null; sourceUrl: string | null;
  postedAt: string | null; firstSeenAt?: string; attribution: string | null; sourceName: string; description?: string | null;
  companyLogo?: string | null; companyEmployees?: number | null; companyEmployeesYear?: number | null;
  fit?: Fit | null; missing?: string[]; queueStatus?: QueueStatus | null;
  /** Why the search found it (docs/features/hybrid-search.md): the words, or how close in meaning. */
  matchReason?: { term: string; field: 'title' | 'company' | 'description'; via: 'SEARCH' | 'SPELLING' | 'TITLE' } | null;
  similarity?: number;
}
type AiToday = 'OK' | 'USER_LIMIT' | 'DAILY_LIMIT';
interface Listing { data: Job[]; fitStatus: string; aiToday?: AiToday; similar?: Job[]; similarStatus?: 'OK' | 'UNAVAILABLE'; pagination: { total: number; totalIsLowerBound?: boolean; hasMore: boolean } }
interface Pipeline {
  consent: typeof PIPELINE_CONSENT & { version: string }; caps: { preparePerDay: number; fillPerDay: number; submitPerDay: number }; today: { prepared: number; fills: number; submits: number }; fillPortals: string[]; submitPortals: string[];
}

const { byId, el, api, act, start, messageOf } = app;
const input = (id: string) => byId<HTMLInputElement>(id);
const button = (id: string) => byId<HTMLButtonElement>(id);
const PAGE = 20;
const MODE: Record<string, string> = { REMOTE: 'Remote', HYBRID: 'Hybrid', ONSITE: 'On-site', LOCAL: 'Local (not remote)' };
const PER = { YEAR: 'year', MONTH: 'month', WEEK: 'week', DAY: 'day', HOUR: 'hour' };
const QUEUE: Partial<Record<QueueStatus, string>> = { QUEUED: 'In your queue', PREPARING: 'Preparing', READY: 'Ready for your review', APPROVED: 'Approved', FAILED: 'Preparation failed, you can retry' };
/** Why AI is paused for this user today (docs/operations/ai-budget.md). Both reset at midnight UTC. */
const AI_TODAY: Partial<Record<AiToday, string>> = {
  USER_LIMIT: 'You have used your AI allowance for today, so scores marked est. are word-match estimates and drafts use templates. It resets at midnight UTC.',
  DAILY_LIMIT: 'JobPilot’s AI is at its daily limit, so scores marked est. are word-match estimates and drafts use templates. It resets at midnight UTC.',
};
const STOPPED: Record<string, string> = {
  PROFILE_EMPTY: 'Add your resume first, so there is something to compare jobs against.', DAILY_CAP: 'Today’s AI scoring limit is reached; the rest are estimates until midnight UTC.',
  USER_SHARE: 'You have used your AI allowance for today; the rest are estimates until midnight UTC.', GLOBAL_BUDGET: 'JobPilot’s AI is at its daily limit; the rest are estimates until midnight UTC.',
  TIMEOUT: 'The AI model was too slow; the rest are estimates.', PROVIDER_ERROR: 'The AI model is unavailable; the rest are estimates.',
};

const address = new URLSearchParams(location.search);
const view = address.get('view') === 'recommended' ? 'matched' : address.get('view') === 'searches' ? 'searches' : 'all';
const wide = matchMedia('(min-width: 1024px)');
const [list, detail, split, status] = [byId('results'), byId('detail'), byId('split'), byId('jobs-status')];
const [similarBox, similarList] = [byId('similar-box'), byId('similar')];
let jobs: Job[] = [];
let chosen: Job | null = null;
/** Counts list loads: an answer that arrives after a newer request is dropped. */
let loads = 0;

const httpsLink = (value: string | null) => { try { const url = new URL(value ?? ''); return url.protocol === 'https:' ? url.href : null; } catch { return null; } };
const chip = (text: string) => el('span', text, { class: 'chip' });

function ago(value: string | null | undefined) {
  if (!value) return '';
  const days = Math.floor((Date.now() - Date.parse(value)) / 86_400_000);
  return days <= 0 ? 'today' : days === 1 ? '1 day ago' : days < 60 ? `${days} days ago` : app.day(value);
}
/** Pay as published: "USD 120K–150K / year". */
function pay(job: Job) {
  const [low, high] = [job.payMin ?? job.payMax, job.payMax ?? job.payMin];
  if (low == null || high == null) return '';
  const money = (value: number) => new Intl.NumberFormat(undefined, { notation: value >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: value >= 10_000 ? 1 : 2 }).format(value);
  return `${job.payCurrency ? `${job.payCurrency} ` : ''}${low === high ? money(low) : `${money(low)}–${money(high)}`}${job.payPeriod ? ` / ${PER[job.payPeriod]}` : ''}`;
}
const scoreBadge = ({ score, method }: Fit) => el('span', `${score}/10${method === 'AI' ? '' : ' est.'}`, { class: method === 'AI' ? 'score' : 'score estimate',
  title: method === 'AI' ? 'Scored by AI against your resume' : 'Estimate from matching words in your resume' });
const facts = (job: Job) => [job.location, job.placeUnclear ? 'Location not confirmed' : '', MODE[job.workMode ?? ''], pay(job), ago(job.postedAt ?? job.firstSeenAt)].filter((fact): fact is string => Boolean(fact));

const WHERE = { title: 'title', company: 'company', description: 'description' } as const;
/** The card's answer to "why did this match?". */
function reason(job: Job): string | null {
  if (typeof job.similarity === 'number') return `${Math.round(job.similarity * 100)}% similar in meaning`;
  const match = job.matchReason;
  if (!match) return null;
  return match.via === 'SEARCH' ? `“${match.term}” in ${WHERE[match.field]}`
    : match.via === 'SPELLING' ? `“${match.term}” in ${WHERE[match.field]} (same thing)` : `Title: ${match.term}`;
}

const detailFacts = (job: Job) => [...facts(job), ...(job.companyEmployees ? [`About ${job.companyEmployees.toLocaleString()} employees (Wikidata, ${job.companyEmployeesYear})`] : [])];
/** The company's logo, or its first letter when there is none or it does not load. */
function logo(job: Job) {
  const letter = el('span', job.company.trim().charAt(0).toUpperCase() || '?', { class: 'round-icon', 'aria-hidden': 'true' });
  if (!job.companyLogo) return letter;
  const image = el('img', '', { src: job.companyLogo, alt: '', loading: 'lazy', class: 'round-icon' });
  image.addEventListener('error', () => image.replaceWith(letter));
  return image;
}

// ---- The list

function card(job: Job) {
  const open = el('button', [logo(job),
    el('span', [el('strong', job.title), el('span', job.company, { class: 'muted' })], { class: 'job-name' }), ...(job.fit ? [scoreBadge(job.fit)] : []),
    el('span', facts(job).map(chip), { class: 'chips' }),
    ...(reason(job) ? [el('span', reason(job)!, { class: 'muted match-reason' })] : []),
  ], { type: 'button', class: 'job-card' });
  open.addEventListener('click', () => choose(job, true));
  return el('li', open, { 'data-job-id': job.id });
}
const cardOf = (job: Job | null) => job && (list.querySelector<HTMLElement>(`li[data-job-id="${CSS.escape(job.id)}"] button`)
  ?? similarList.querySelector<HTMLElement>(`li[data-job-id="${CSS.escape(job.id)}"] button`));

function draw(found: Job[]) {
  jobs = found;
  list.replaceChildren(...jobs.map(card));
  if (!jobs.length) { chosen = null; detail.hidden = true; }
  else if (wide.matches) choose(jobs[0]!);
}

// ---- The chosen job: beside the list on a wide screen, in its place on a small one

let listScroll = 0;
function choose(job: Job, pressed = false) {
  cardOf(chosen)?.removeAttribute('aria-current');
  chosen = job;
  cardOf(job)?.setAttribute('aria-current', 'true');
  showDetail(job);
  detail.scrollTop = 0;
  if (pressed && !wide.matches && !split.classList.contains('open')) {
    listScroll = scrollY;
    history.pushState({ job: job.id }, '');
    split.classList.add('open');
    scrollTo(0, 0);
    byId('detail-title').focus({ preventScroll: true });
  }
}
/** Both the Back link and the browser's own Back end here. */
addEventListener('popstate', () => {
  if (!split.classList.contains('open')) return;
  split.classList.remove('open');
  scrollTo(0, listScroll);
  cardOf(chosen)?.focus({ preventScroll: true });
});

function showDetail(job: Job) {
  const back = el('button', '← Back to jobs', { type: 'button', class: 'link back' });
  back.addEventListener('click', () => history.back());
  const source = httpsLink(job.sourceUrl);
  const credit = job.attribution ?? job.sourceName ?? 'Original posting';
  const description = el('div', '');
  const result = el('p', '', { class: 'muted', role: 'status' });
  detail.replaceChildren(back, el('div', [logo(job),
    el('div', [el('h2', job.title, { id: 'detail-title', tabindex: '-1' }), el('p', job.company, { class: 'muted' })]), ...(job.fit ? [scoreBadge(job.fit)] : [])], { class: 'job-head' }),
  el('p', detailFacts(job).map(chip), { class: 'chips' }), actions(job, result), result);
  if (job.fit?.reasons.length) detail.append(el('div', [el('h3', 'How it fits you'), el('p', job.fit.reasons.join(' '))], { class: 'job-fit' }));
  if (job.missing?.length) detail.append(el('h3', 'Not shown in your profile'), el('p', job.missing.map(chip), { class: 'chips' }));
  detail.append(cvMatch(job));
  detail.append(description, el('p', source ? el('a', credit, { href: source, target: '_blank', rel: 'noopener noreferrer' }) : credit, { class: 'muted attribution' }));
  detail.hidden = false;
  if (job.description !== undefined) showDescription(job, description); else void loadRest(job, description);
}
interface CvMatch { score: number; keywords: number | null; title: { closest: string | null; similarity: number }; missing: { required: string[]; preferred: string[] };
  skills: Array<{ skill: string; matched: boolean }> }
/** "Check my CV for this job" (docs/features/cv-check.md): the job's skills your resume shows and the ones it does not. */
function cvMatch(job: Job): HTMLElement {
  const box = el('div', '', { class: 'cv-match' });
  const check = el('button', 'Check my CV for this job', { type: 'button', class: 'secondary' });
  const note = el('p', '', { class: 'muted', role: 'status' });
  box.append(check, note);
  check.addEventListener('click', () => void act(check, note, 'Comparing your CV with this job…', async () => {
    const { data } = await api<{ data: CvMatch }>(`/api/v1/cv-check/job?jobId=${encodeURIComponent(job.id)}`);
    const found = data.skills.filter((item) => item.matched).length;
    const lines = [
      el('li', data.keywords === null ? 'The posting names no skills JobPilot knows, so this compares job titles only.' : `Your CV shows ${found} of the ${data.skills.length} skills this job asks for.`),
      ...(data.missing.required.length ? [el('li', ['Required, not on your CV: ', el('strong', data.missing.required.join(', '))])] : []),
      ...(data.missing.preferred.length ? [el('li', `Nice to have, not on your CV: ${data.missing.preferred.join(', ')}`)] : []),
      ...(data.missing.required.length || data.missing.preferred.length ? [el('li', 'Add one only if you have used it, in a point that shows how.', { class: 'muted' })] : []),
    ];
    box.replaceChildren(el('h3', `CV match: ${data.score}/100`), el('ul', lines), el('p', el('a', 'Improve your CV in general', { href: '/resume/check' })));
    return '';
  }));
  return box;
}

function showDescription(job: Job, holder: HTMLElement) {
  holder.replaceChildren(el('h3', 'About the job'), ...(job.description ? [el('pre', job.description)] : [el('p', 'The source gives no description. Open the original posting below.', { class: 'muted' })]));
  if (job.paySource === 'TEXT') holder.prepend(el('p', 'The pay was read from the description.', { class: 'muted' }));
}
async function loadRest(job: Job, holder: HTMLElement) {
  holder.replaceChildren(el('p', 'Loading the description…', { class: 'muted' }));
  try {
    const { data } = await api<{ data: Job }>(`/api/v1/jobs/${encodeURIComponent(job.id)}`);
    Object.assign(job, { description: data.description ?? null, payMin: data.payMin, payMax: data.payMax, payCurrency: data.payCurrency, payPeriod: data.payPeriod, paySource: data.paySource });
    if (chosen !== job) return; // another job was opened meanwhile
    detail.querySelector('.chips')?.replaceWith(el('p', detailFacts(job).map(chip), { class: 'chips' }));
    showDescription(job, holder);
  } catch (error) { holder.replaceChildren(el('p', `The description could not be loaded. ${messageOf(error)}`, { class: 'muted' })); }
}

function actions(job: Job, result: HTMLElement) {
  const row = el('p', '', { class: 'actions' });
  const note = el('span', '', { class: 'muted', id: 'prepare-note' });
  const started = job.queueStatus && job.queueStatus !== 'QUEUED' && job.queueStatus !== 'FAILED';
  if (job.queueStatus) row.append(el('span', QUEUE[job.queueStatus] ?? job.queueStatus, { class: 'badge level-active' }));
  if (started) row.append(el('a', 'Open your queue', { href: '/queue', class: 'button' }));
  else {
    const prepare = el('button', 'Prepare application', { type: 'button', 'aria-describedby': 'prepare-note' });
    wirePrepare(job, prepare, note, result);
    row.append(prepare);
  }
  const save = el('button', 'Save', { type: 'button', class: 'secondary' });
  save.addEventListener('click', async () => {
    save.disabled = true;
    try { await api(`/api/v1/jobs/${encodeURIComponent(job.id)}/save`, 'POST'); save.textContent = 'Saved'; } catch (error) { save.disabled = false; result.textContent = messageOf(error); }
  });
  row.append(save);
  if (view === 'all') {
    const check = el('button', 'Check fit', { type: 'button', class: 'secondary' });
    check.addEventListener('click', () => void act(check, result, 'Checking…', async () => {
      const { data } = await api<{ data: { band: string; score: number; missingTerms?: string[]; reasons?: string[] } }>(`/api/v1/jobs/${encodeURIComponent(job.id)}/match`, 'POST', {});
      const missing = (data.missingTerms ?? []).slice(0, 5).join(', ');
      const band = { STRONG: 'Strong fit', POSSIBLE: 'Possible fit', LOW: 'Low fit' }[data.band] ?? 'Fit';
      return [`${band} · ${Math.round(data.score)}/100`, missing && `not in your profile: ${missing}`, data.reasons?.[0]].filter(Boolean).join(' · ');
    }));
    row.append(check);
  } else if (!started) {
    const dismiss = el('button', 'Not for me', { type: 'button', class: 'secondary' });
    dismiss.addEventListener('click', async () => {
      dismiss.disabled = true;
      try { await api(`/api/v1/queue/${encodeURIComponent(job.id)}/dismiss`, 'POST'); } catch (error) { dismiss.disabled = false; result.textContent = messageOf(error); return; }
      const at = jobs.indexOf(job);
      cardOf(job)?.parentElement?.remove();
      jobs.splice(at, 1);
      status.textContent = `${job.title} is hidden. ${jobs.length} left in this list.`;
      if (chosen !== job) return; // they already moved on to another job
      const next = jobs[at] ?? jobs[at - 1] ?? null;
      const reading = split.classList.contains('open');
      chosen = next;
      if (reading) history.back(); // popstate puts the focus on the next card
      else if (next) { choose(next); cardOf(next)?.focus(); } else detail.hidden = true;
    });
    row.append(dismiss);
  }
  row.append(note);
  return row;
}

/** Two clicks: the first shows the exact consent statement, the second agrees to it. */
function wirePrepare(job: Job, prepare: HTMLButtonElement, note: HTMLElement, result: HTMLElement) {
  const consent = { processJobPage: true, policyVersion: '1' };
  note.textContent = 'Nothing is submitted; you review everything first.';
  prepare.addEventListener('click', async () => {
    const apply = httpsLink(job.applyUrl);
    if (!apply && !job.queueStatus) { result.textContent = 'This job has no usable application link.'; return; }
    if (prepare.dataset.confirm !== '1') {
      prepare.dataset.confirm = '1';
      prepare.textContent = 'I agree, prepare';
      note.textContent = 'I agree that JobPilot may retrieve and extract this public job page for my review.';
      return;
    }
    prepare.disabled = true;
    result.textContent = 'Reading the job page…';
    try {
      const { data } = job.queueStatus ? await api<{ data: { sessionId: string } }>(`/api/v1/queue/${encodeURIComponent(job.id)}/prepare`, 'POST', { consent }) : await intake(apply!, consent);
      location.assign(`/instant-apply/sessions/${encodeURIComponent(data.sessionId)}`);
    } catch (error) { prepare.disabled = false; result.textContent = messageOf(error); }
  });
}
/** Not app.api(): this one call needs an idempotency key. */
async function intake(sourceUrl: string, consent: object): Promise<{ data: { sessionId: string } }> {
  const response = await fetch('/api/v1/instant-apply/intakes', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ sourceUrl, consent }) });
  const body = await response.json().catch(() => ({})) as { data?: { sessionId: string }; error?: { message?: string } };
  if (!response.ok || !body.data) throw new Error(body.error?.message || 'The job page could not be read. Try again in a moment.');
  return { data: body.data };
}

function showAiToday(value: AiToday | undefined) {
  const text = value && AI_TODAY[value];
  byId('ai-today').textContent = text ?? '';
  byId('ai-today').hidden = !text;
}

// ---- All jobs

async function loadAll(reset: boolean) {
  const params = new URLSearchParams();
  for (const [name, id] of [['query', 'query'], ['location', 'location'], ['workMode', 'mode']] as const) if (input(id).value.trim()) params.set(name, input(id).value.trim());
  if (reset) history.replaceState(null, '', `/jobs${params.size ? `?${params}` : ''}`);
  const offset = reset ? 0 : jobs.length;
  const load = ++loads;
  params.set('limit', String(PAGE));
  params.set('offset', String(offset));
  const { data, pagination, fitStatus, aiToday, similar, similarStatus } = await api<Listing>(`/api/v1/jobs?${params}`);
  if (load !== loads) return;
  if (reset) draw(data); else { jobs.push(...data); list.append(...data.map(card)); }
  if (reset) drawSimilar(similar ?? [], similarStatus);
  status.textContent = !jobs.length ? 'No jobs match yet. Try fewer words, or check back after the next collection run.'
    : `Showing ${jobs.length} of ${pagination.total.toLocaleString()}${pagination.totalIsLowerBound ? '+' : ''} jobs${fitStatus === 'NO_PROFILE' ? '. Add your resume to see how well each job fits you.' : ''}`;
  button('more').hidden = !pagination.hasMore;
  button('score-ai').hidden = fitStatus !== 'OK' || (aiToday !== undefined && aiToday !== 'OK') || !jobs.some((job) => job.fit?.method === 'RULES');
  showAiToday(aiToday);
}
/** Jobs close in meaning that the words missed: a list of their own, so paging the word results never mixes them in. */
function drawSimilar(found: Job[], state: Listing['similarStatus']) {
  similarList.replaceChildren(...found.map(card));
  byId('similar-note').textContent = state === 'UNAVAILABLE' ? 'Similar jobs are unavailable right now; the results above are word matches.'
    : 'Close in meaning to your search, without its exact words. Check the title before you apply.';
  similarBox.hidden = state === undefined || (state === 'OK' && !found.length);
  if (!jobs.length && found.length && wide.matches) choose(found[0]!);
}
button('more').addEventListener('click', () => void act(button('more'), status, 'Loading…', async () => { await loadAll(false); return status.textContent ?? ''; }));
byId('search').addEventListener('submit', (event) => {
  event.preventDefault();
  status.textContent = 'Searching…';
  loadAll(true).catch((error) => { status.textContent = messageOf(error); });
});
// Replace word-match estimates on the listed jobs with AI scores (counts toward the daily AI scoring limit).
button('score-ai').addEventListener('click', () => void act(button('score-ai'), byId('score-ai-status'), 'Scoring these jobs against your resume…', async () => {
  const jobIds = jobs.filter((job) => job.fit?.method === 'RULES').map((job) => job.id).slice(0, 50);
  const { data } = await api<{ data: { scores: Record<string, Fit>; aiScored: number; aiStoppedBecause: string | null } }>('/api/v1/recommendations/score', 'POST', { jobIds });
  for (const job of jobs) { const fit = data.scores[job.id]; if (fit) { job.fit = fit; cardOf(job)?.parentElement?.replaceWith(card(job)); } }
  if (chosen) choose(chosen);
  button('score-ai').hidden = !jobs.some((job) => job.fit?.method === 'RULES');
  return `${data.aiScored} scored by AI. ${STOPPED[data.aiStoppedBecause ?? ''] ?? ''}`;
}));

byId('save-panel').addEventListener('toggle', () => {
  const name = input('save-name');
  if (!name.value) name.value = [input('query').value.trim(), input('location').value.trim(), MODE[input('mode').value]].filter(Boolean).join(', ').slice(0, 100);
});
button('save-confirm').addEventListener('click', async () => {
  const note = byId('save-result');
  button('save-confirm').disabled = true;
  try {
    await api('/api/v1/saved-searches', 'POST', { name: input('save-name').value, query: input('query').value.trim(), location: input('location').value.trim(), workMode: input('mode').value, minScore: Number(input('save-min').value) });
    note.replaceChildren('Saved. ', el('a', 'See your matched jobs', { href: '/jobs?view=recommended' }));
  } catch (error) { note.textContent = messageOf(error); } finally { button('save-confirm').disabled = false; }
});

// ---- Matched for you

async function loadMatched() {
  const load = ++loads;
  const { data, pagination, aiToday } = await api<{ data: Recommendation[]; aiToday?: AiToday; pagination: { total: number } }>(`/api/v1/recommendations?limit=50&minScore=${input('min').value}`);
  if (load !== loads) return;
  draw(data.map(({ score, method, reasons, ...job }) => ({ ...job, fit: { score, method, reasons } })));
  showAiToday(aiToday);
  if (pagination.total) status.textContent = data.length < pagination.total ? `The best ${data.length} of ${pagination.total.toLocaleString()} matched jobs.` : `${pagination.total} matched ${pagination.total === 1 ? 'job' : 'jobs'}, best first.`;
  else status.replaceChildren('No matched jobs at this score yet. Choose a lower score, press Score new jobs now, or ', el('a', 'save another search', { href: '/jobs' }), '.');
}
input('min').addEventListener('change', () => { loadMatched().catch((error) => { status.textContent = messageOf(error); }); });
button('refresh').addEventListener('click', async () => {
  button('refresh').disabled = true;
  status.textContent = 'Scoring jobs against your resume. This can take a minute.';
  try {
    const { data } = await api<{ data: PassResult }>('/api/v1/recommendations/refresh', 'POST', {});
    if (!data.searches) status.replaceChildren('Save a search first: ', el('a', 'search all jobs', { href: '/jobs' }), ', then choose Save this search.');
    else {
      await loadMatched();
      status.textContent = `Checked ${data.candidates} jobs (${data.aiScored} scored by AI, ${data.rulesScored} estimated, ${data.reused} unchanged). ${data.queued} added to your queue. ${STOPPED[data.aiStoppedBecause ?? ''] ?? ''}`;
    }
  } catch (error) { status.textContent = messageOf(error); } finally { button('refresh').disabled = false; }
});

// ---- Saved searches

async function loadSearches() {
  const [{ data }, pipeline, profiles] = await Promise.all([api<{ data: SavedSearch[] }>('/api/v1/saved-searches'),
    api<{ data: Pipeline }>('/api/v1/pipeline'), api<{ data: Array<{ id: string; name: string }> }>('/api/v1/candidate-profiles')]);
  byId('searches').replaceChildren(...(data.length ? data.map((search) => searchRow(search, pipeline.data, profiles.data)) : [el('li', 'No saved searches yet.', { class: 'muted' })]));
}
function searchRow(search: SavedSearch, pipeline: Pipeline, profiles: Array<{ id: string; name: string }>) {
  const note = byId('searches-status');
  const flags = [search.active ? '' : 'paused', search.autoPrepare ? 'auto-prepare' : '', search.autoFill ? 'auto-fill' : '', search.autoSubmit ? 'auto-submit' : ''].filter(Boolean).join(', ');
  const wants = [search.query, search.location, MODE[search.workMode], search.minPay && search.payCurrency ? `${search.payCurrency} ${Math.round(search.minPay / 1000)}K+/yr` : '', search.exclude.length ? `not ${search.exclude.join(', ')}` : ''].filter(Boolean).join(', ');
  const toggle = el('button', search.active ? 'Pause' : 'Resume', { type: 'button', class: 'secondary', 'aria-label': `${search.active ? 'Pause' : 'Resume'} ${search.name}` });
  const remove = el('button', 'Delete', { type: 'button', class: 'secondary', 'aria-label': `Delete ${search.name}` });
  toggle.addEventListener('click', () => void act(toggle, note, 'Saving…', async () => {
    await api(`/api/v1/saved-searches/${search.id}`, 'PATCH', { active: !search.active });
    await loadSearches();
    return `${search.name} is ${search.active ? 'paused' : 'running again'}.`;
  }));
  remove.addEventListener('click', () => {
    if (remove.dataset.confirm !== '1') { remove.dataset.confirm = '1'; remove.textContent = 'Confirm delete'; remove.setAttribute('aria-label', `Confirm delete ${search.name}`); return; }
    void act(remove, note, 'Deleting…', async () => { await api(`/api/v1/saved-searches/${search.id}`, 'DELETE'); await loadSearches(); return `${search.name} was deleted.`; });
  });
  return el('li', [el('span', [el('strong', search.name), ` · ${[wants, `${search.minScore}+`, flags].filter(Boolean).join(' · ')}`]), el('span', [toggle, ' ', remove]), automation(search, pipeline, profiles)]);
}
/** Automation for one search: each step is off until the user ticks it and agrees to the statement shown beside it. */
function automation(search: SavedSearch, { consent, caps, today, fillPortals, submitPortals }: Pipeline, profiles: Array<{ id: string; name: string }>) {
  const tick = (text: string, on: boolean) => {
    const box = el('input', '', { type: 'checkbox' });
    box.checked = on;
    return { box, label: el('label', [box, text], { class: 'check' }) };
  };
  const prepare = tick('Prepare matches automatically', search.autoPrepare);
  const fill = tick(`Also fill supported forms (never submits)${profiles.length ? '' : '. Create a candidate profile first'}`, search.autoFill);
  const submit = tick(submitPortals.length ? 'Also submit them for me' : 'Also submit them for me (turned off on this server)', search.autoSubmit);
  const [prepareConsent, fillConsent, submitConsent] = [el('p', consent.prepare, { class: 'muted' }), el('p', consent.fill, { class: 'muted' }),
    el('p', `${consent.submit} Sites: ${submitPortals.join(', ')}. Needs “Let JobPilot submit for me” on the Automation page.`, { class: 'muted' })];
  const profile = el('select', [el('option', 'Choose a profile', { value: '' }), ...profiles.map((item) => el('option', item.name, { value: item.id }))], { id: `auto-profile-${search.id}` });
  profile.value = search.candidateProfileId ?? '';
  const profileRow = el('div', [el('label', 'Profile whose facts fill the forms', { for: profile.id }), profile]);
  const save = el('button', 'Save automation', { type: 'button' });
  const result = el('p', '', { class: 'muted', role: 'status' });
  const sync = () => {
    fill.box.disabled = !prepare.box.checked;
    if (!prepare.box.checked) fill.box.checked = false;
    submit.box.disabled = !fill.box.checked || (!submitPortals.length && !search.autoSubmit);
    if (!fill.box.checked) submit.box.checked = false;
    submitConsent.hidden = !submit.box.checked || search.autoSubmit;
    prepareConsent.hidden = !prepare.box.checked || search.autoPrepare;
    fillConsent.hidden = !fill.box.checked || search.autoFill;
    profileRow.hidden = !fill.box.checked;
  };
  prepare.box.addEventListener('change', sync);
  fill.box.addEventListener('change', sync);
  submit.box.addEventListener('change', sync);
  sync();
  save.addEventListener('click', () => void act(save, result, 'Saving…', async () => {
    const agreed = { version: consent.version, prepare: prepare.box.checked && !search.autoPrepare ? true : undefined, fill: fill.box.checked && !search.autoFill ? true : undefined,
      submit: submit.box.checked && !search.autoSubmit ? true : undefined };
    await api(`/api/v1/saved-searches/${search.id}/automation`, 'PUT', { autoPrepare: prepare.box.checked, autoFill: fill.box.checked, autoSubmit: submit.box.checked, candidateProfileId: fill.box.checked ? profile.value || null : undefined, consent: agreed });
    await loadSearches();
    byId('searches-status').textContent = `Automation saved for ${search.name}.`;
    return '';
  }));
  return el('details', [el('summary', `Automate${search.autoPrepare ? ' (on)' : ''}`), prepare.label, prepareConsent, fill.label, fillConsent, submit.label, submitConsent,
    el('p', fillPortals.length ? `Forms this server can fill: ${fillPortals.join(', ')}. Other jobs stop at Ready for you.` : 'Form filling is not enabled on this server; jobs stop at Ready for you.', { class: 'muted' }),
    profileRow, el('p', `Daily limits: ${caps.preparePerDay} prepared, ${caps.fillPerDay} forms filled, ${caps.submitPerDay} submitted. Used today: ${today.prepared}, ${today.fills} and ${today.submits}.`, { class: 'muted' }), save, result]);
}

// ---- Start

const tab = { matched: '/jobs?view=recommended', all: '/jobs', searches: '/jobs?view=searches' }[view];
document.querySelector(`.subnav a[href="${tab}"]`)!.setAttribute('aria-current', 'page');
byId('jobs-view').hidden = view === 'searches';
byId('searches-view').hidden = view !== 'searches';
byId('search').hidden = byId('save-panel').hidden = view !== 'all';
byId('rec-tools').hidden = view !== 'matched';
input('query').value = address.get('query') ?? '';
input('location').value = address.get('location') ?? '';
input('mode').value = MODE[address.get('workMode') ?? ''] ? address.get('workMode')! : '';
void start(() => view === 'matched' ? loadMatched() : view === 'searches' ? loadSearches() : loadAll(true));
