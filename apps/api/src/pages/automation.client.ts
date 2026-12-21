/**
 * Browser script of the Automation page (automation.ts). The folded answers and the score save when they change; who
 * submits has its own Save button, because that choice should be deliberate. Only `import type` works here.
 */
import type { ExecutionMode } from '../../../../packages/execution/src/execution-settings.ts';
import type { AnswerCategory } from '../../../../packages/application-answers/src/answers.ts';
import type { Resume } from '../../../../packages/resume/src/resume.ts';
import type { StoredResume } from '../../../../packages/resume/src/resume-service.ts';
import type { SavedSearch } from '../../../../packages/scoring/src/scoring-service.ts';

interface Autopilot { executionMode: ExecutionMode; submitAvailable: boolean; sensitiveDefaults: boolean; encryptionConfigured: boolean }
/** `hidden` in support mode: an admin does not see these answers. */
interface Answer { id: string; category: AnswerCategory | null; answer: string | null; hidden?: boolean }
type Box = HTMLInputElement | HTMLSelectElement;
type Basics = NonNullable<Resume['basics']>;

const { byId, el, api, act, start, messageOf } = app;
const boxes = (fold: string) => [...document.querySelectorAll<Box>(`#${fold} .form-grid :is(input, select)`)];

// ---- Folded answers

/** What each group needs to count as complete; Links needs any one of its boxes. */
const NEEDED: Record<string, string[]> = { personal: ['p-name', 'p-email', 'p-phone'], address: ['p-city', 'p-countryCode'], work: ['a-WORK_AUTHORIZATION', 'a-VISA_SPONSORSHIP'], links: [] };
function showState(fold: string) {
  const missing = NEEDED[fold]!.filter((id) => !byId<Box>(id).value.trim()).length;
  const done = fold === 'links' ? boxes(fold).some((box) => box.value.trim()) : !missing;
  byId(fold).classList.toggle('done', done);
  byId(fold).querySelector('.state')!.textContent = done ? 'Complete' : missing ? `${missing} to fill in` : 'Optional';
}

const LOCATION = ['address', 'city', 'region', 'postalCode', 'countryCode'] as const;
const NETWORKS: Record<string, string> = { linkedin: 'LinkedIn', github: 'GitHub' };
const isNetwork = (key: string) => (profile: { network?: string }) => profile.network?.toLowerCase() === key;
const place = (key: string) => LOCATION.find((name) => name === key);
const readBasics = (basics: Basics, key: string) => (key in NETWORKS ? basics.profiles?.find(isNetwork(key))?.url : place(key) ? basics.location?.[place(key)!] : basics[key as 'name']) ?? '';
function withValue(basics: Basics, key: string, value: string): Basics {
  if (place(key)) return { ...basics, location: { ...basics.location, [key]: value } };
  if (!(key in NETWORKS)) return { ...basics, [key]: value };
  return { ...basics, profiles: [...(basics.profiles ?? []).filter((profile) => !isNetwork(key)(profile)), ...(value ? [{ network: NETWORKS[key]!, url: value }] : [])] };
}

/** Reads the newest resume first and changes only this one detail, so nothing saved elsewhere is undone. */
async function saveDetail(key: string, value: string) {
  const { data } = await api<{ data: StoredResume | null }>('/api/v1/resume');
  const resume = { ...data?.resume, basics: withValue(data?.resume.basics ?? {}, key, value) };
  await api('/api/v1/resume', 'PUT', { resume, ...(data ? { expectedVersion: data.version } : {}) });
}
const answerIds = new Map<string, string>();
async function saveAnswer(category: string, answer: string) {
  if (answer) answerIds.set(category, (await api<{ data: Answer }>('/api/v1/application-answers', 'PUT', { category, answer })).data.id);
  else if (answerIds.has(category)) { await api(`/api/v1/application-answers/${answerIds.get(category)}`, 'DELETE'); answerIds.delete(category); }
}

/** Saves run one after the other: two at once would both start from the same version of the resume. */
let saving = Promise.resolve();
let waiting = 0;
const saveWhenChanged = (fold: string, box: Box) => box.addEventListener('change', () => {
  const note = byId(fold).querySelector<HTMLElement>('[role=status]')!;
  const value = box.value.trim();
  showState(fold);
  if (!box.checkValidity()) { note.textContent = `Not saved. ${box.title || box.validationMessage}`; return; }
  note.textContent = 'Saving…';
  waiting++;
  saving = saving.then(async () => {
    const [kind, key] = [box.id.slice(0, 1), box.id.slice(2)];
    try { await (kind === 'p' ? saveDetail(key, value) : saveAnswer(key, value)); note.textContent = 'Saved.'; }
    catch (error) { note.textContent = `Not saved. ${messageOf(error)}`; } finally { waiting--; }
  });
});
for (const fold of Object.keys(NEEDED)) for (const box of boxes(fold)) saveWhenChanged(fold, box);

function showAnswers(answers: Answer[], autopilot: Autopilot) {
  answerIds.clear();
  for (const box of boxes('work')) {
    const saved = answers.find((answer) => answer.category === box.id.slice(2));
    box.disabled = !autopilot.encryptionConfigured || Boolean(saved?.hidden);
    if (saved) answerIds.set(saved.category!, saved.id);
    const value = saved?.hidden ? 'Hidden' : saved?.answer ?? '';
    // An answer saved elsewhere in other words ("Yes, EU citizen") stays as it is.
    if (box instanceof HTMLSelectElement && ![...box.options].some((option) => option.value === value)) box.append(el('option', value));
    box.value = value;
  }
  if (!autopilot.encryptionConfigured) byId('work-note').textContent = 'This server has no encryption key yet, so it cannot keep these answers. You answer them on each form.';
  else if (!autopilot.sensitiveDefaults) byId('work-note').textContent = 'Your answers are kept, but this server does not fill them in on its own yet. You answer these questions on each form.';
}

// ---- Minimum fit score: kept per saved search, set here for all of them

const slider = byId<HTMLInputElement>('min-score');
let searches: SavedSearch[] = [];
const showScore = () => { byId('score-value').textContent = `${slider.value}/10`; slider.setAttribute('aria-valuetext', `${slider.value} out of 10`); };
async function loadSearches() {
  searches = (await api<{ data: SavedSearch[] }>('/api/v1/saved-searches')).data;
  const scores = searches.map((search) => search.minScore);
  const [low, high] = [Math.min(...scores), Math.max(...scores)];
  slider.disabled = !searches.length;
  slider.value = String(searches.length ? low : 7);
  showScore();
  byId('score-note').replaceChildren(...(!searches.length ? [el('a', 'Save a search', { href: '/jobs' }), ' first. JobPilot then queues its jobs at or above this score.']
    : [low === high ? 'JobPilot queues only jobs at or above this score.' : `Your searches use different scores, from ${low} to ${high}. Moving the slider sets them all.`]));
}
slider.addEventListener('input', showScore);
/** An arrow key changes the score one step at a time, so wait for the last step before saving. */
let pause: ReturnType<typeof setTimeout> | undefined;
const saveScore = () => act(slider, byId('score-result'), 'Saving…', async () => {
  const minScore = Number(slider.value);
  // Show what is really saved again, also when saving failed half-way.
  try { for (const search of searches) if (search.minScore !== minScore) await api(`/api/v1/saved-searches/${search.id}`, 'PATCH', { minScore }); } finally { await loadSearches(); }
  return `Saved for ${searches.length === 1 ? 'your saved search' : `all ${searches.length} saved searches`}.`;
}).then(() => { pause = undefined; if (document.activeElement === document.body) slider.focus(); });
slider.addEventListener('change', () => { clearTimeout(pause); pause = setTimeout(() => void saveScore(), 500); });

addEventListener('beforeunload', (event) => { if (waiting || pause) event.preventDefault(); });

// ---- Who submits

const modes = [...document.querySelectorAll<HTMLInputElement>('#mode input')];
const save = byId<HTMLButtonElement>('mode-save');
const result = byId('mode-result');
async function loadMode() {
  const { data } = await api<{ data: Autopilot }>('/api/v1/autopilot');
  for (const mode of modes) {
    mode.checked = mode.value === data.executionMode;
    mode.disabled = mode.value === 'AUTONOMOUS' && !data.submitAvailable && !mode.checked;
  }
  byId('mode-note').textContent = data.submitAvailable ? 'JobPilot can submit on some sites only. Everywhere else you submit on the employer’s site.'
    : 'Submitting is turned off on this server, so for now you always submit on the employer’s site, whatever you choose here.';
  return data;
}
for (const mode of modes) mode.addEventListener('change', () => { result.textContent = 'Not saved yet.'; });
save.addEventListener('click', () => void act(save, result, 'Saving…', async () => {
  // Show what is really saved again, also when saving failed.
  try { await api('/api/v1/execution-preference', 'PATCH', { mode: modes.find((mode) => mode.checked)?.value }); } finally { await loadMode(); }
  return 'Saved.';
}));

const digest = byId<HTMLInputElement>('digest');
digest.addEventListener('change', () => void act(digest, byId('digest-note'), 'Saving…', async () => {
  try { await api('/api/v1/daily-digest', 'PUT', { enabled: digest.checked }); }
  catch (error) { digest.checked = !digest.checked; throw error; }
  return digest.checked ? 'On. Only sent when something is waiting.' : 'Off.';
}));

void start(async () => {
  digest.checked = (await api<{ data: { enabled: boolean } }>('/api/v1/daily-digest')).data.enabled;
  const [autopilot, resume, answers] = await Promise.all([loadMode(), api<{ data: StoredResume | null }>('/api/v1/resume'), api<{ data: Answer[] }>('/api/v1/application-answers'), loadSearches()]);
  for (const fold of ['personal', 'address', 'links']) for (const box of boxes(fold)) box.value = readBasics(resume.data?.resume.basics ?? {}, box.id.slice(2));
  showAnswers(answers.data, autopilot);
  Object.keys(NEEDED).forEach(showState);
});
