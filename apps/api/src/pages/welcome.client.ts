/** Browser script of the first-run setup (welcome.ts). Only `import type` works here: nothing is bundled. */
import type { Resume } from '../../../../packages/resume/src/resume.ts';
import type { StoredResume } from '../../../../packages/resume/src/resume-service.ts';
import type { CvImportPreview } from '../../../../packages/cv-import/src/cv-import-service.ts';
import type { PassResult, Recommendation, SavedSearch } from '../../../../packages/scoring/src/scoring-service.ts';
import type { Dashboard } from '../application/dashboard.ts';

const { byId, el, api, act, start, messageOf } = app;
const input = (id: string) => byId<HTMLInputElement>(id);
const MAX_TITLES = 5;
let resume: Resume | null = null;
/** Read from the CV but not saved yet: "Save and continue" saves it. */
let unsaved: (CvImportPreview & { cvId: string }) | null = null;
let hadSearches = false;
/** Searches this page has saved, by job title, so going back changes them instead of adding copies. */
const saved = new Map<string, string>();

/** Shows one part of a step and moves focus to its heading, so screen readers hear what changed. */
function show(step: 1 | 2 | 3, part?: string) {
  for (const number of [1, 2, 3]) byId(`step-${number}`).hidden = number !== step;
  if (part) for (const child of byId(`step-${step}`).children) (child as HTMLElement).hidden = child.id !== part;
  byId('step-text').textContent = `Step ${step} of 3`;
  document.querySelectorAll('.dots i').forEach((dot, index) => { dot.className = index + 1 < step ? 'done' : index + 1 === step ? 'now' : ''; });
  byId('skip-line').hidden = step === 3;
  [...document.querySelectorAll<HTMLElement>(`#step-${step} h1`)].find((heading) => heading.offsetParent)?.focus();
}

// ---- Step 1: the CV

async function readCv(file: File) {
  const error = byId('cv-error');
  error.hidden = true;
  const fail = (text: string) => { show(1, 'cv-choose'); error.textContent = text; error.hidden = false; };
  if (!/[.](pdf|docx?)$/i.test(file.name)) return fail('Choose a PDF, DOC or DOCX file.');
  if (file.size > 5 * 1024 * 1024) return fail('That file is over 5 MB.');
  show(1, 'cv-reading');
  byId('doing-upload').className = 'now';
  byId('doing-read').className = '';
  try {
    const response = await fetch('/api/v1/profile/cv', { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: file });
    const result = await response.json().catch(() => ({})) as { data?: { id: string }; error?: { message: string } };
    if (!response.ok || !result.data) throw new Error(result.error?.message || 'The upload failed. Try again.');
    byId('doing-upload').className = 'done';
    byId('doing-read').className = 'now';
    const cvId = result.data.id;
    unsaved = { ...(await api<{ data: CvImportPreview }>('/api/v1/resume/import/preview', 'POST', { cvId, useAi: false })).data, cvId };
    showCv(unsaved);
  } catch (problem) { fail(messageOf(problem)); }
}

function showCv({ proposed, report, source }: CvImportPreview) {
  const count = (number: number, one: string, many: string) => `${number} ${number === 1 ? one : many}`;
  const skills = [...new Set((proposed.skills ?? []).flatMap((group) => group.keywords?.length ? group.keywords : [group.name ?? '']).filter(Boolean))];
  byId('cv-name').textContent = proposed.basics?.name ?? 'Name not found';
  byId('cv-label').textContent = proposed.basics?.label ?? proposed.work?.[0]?.position ?? '';
  byId('cv-counts').textContent = [count(proposed.work?.length ?? 0, 'role', 'roles'), count(proposed.education?.length ?? 0, 'education entry', 'education entries'), count(skills.length, 'skill', 'skills')].join(' · ');
  byId('cv-skills').replaceChildren(...skills.slice(0, 8).map((skill) => el('span', skill, { class: 'chip' })), ...(skills.length > 8 ? [el('span', `+${skills.length - 8} more`, { class: 'chip' })] : []));
  const missing = !proposed.work?.length || !skills.length;
  byId('cv-warning').hidden = !missing && report.unplaced <= 5;
  byId('cv-warning').textContent = 'Some parts could not be read, which happens with columns, tables and icons. Continue, then add what is missing on the Resume page.';
  byId('cv-source').textContent = source.name;
  byId('cv-note').textContent = '';
  show(1, 'cv-read');
}

const drop = byId('drop');
input('cv-file').addEventListener('change', () => { const file = input('cv-file').files?.[0]; input('cv-file').blur(); if (file) void readCv(file).finally(() => { input('cv-file').value = ''; }); });
for (const name of ['dragenter', 'dragover']) drop.addEventListener(name, (event) => { event.preventDefault(); drop.classList.add('over'); });
for (const name of ['dragleave', 'drop']) drop.addEventListener(name, (event) => { event.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', (event) => { const file = event.dataTransfer?.files[0]; if (file) void readCv(file); });
byId('cv-replace').addEventListener('click', () => show(1, 'cv-choose'));
byId('cv-later').addEventListener('click', () => openSearch());
byId<HTMLButtonElement>('cv-next').addEventListener('click', () => void act(byId<HTMLButtonElement>('cv-next'), byId('cv-note'), 'Saving…', async () => {
  if (unsaved) {
    const { cvId, version, choices } = unsaved;
    resume = (await api<{ data: StoredResume }>('/api/v1/resume/import/apply', 'POST', { cvId, version, choices, useAi: false })).data.resume;
    unsaved = null;
  }
  if (hadSearches) void findMatches(); else openSearch();
  return '';
}));

// ---- Step 2: the searches

function chipField(id: string) {
  const field = byId(id);
  const [list, box, add] = [field.querySelector('.chips')!, field.querySelector('input')!, field.querySelector('button')!];
  const ticks = () => [...list.querySelectorAll('input')];
  const put = (text: string) => {
    const value = text.trim().replace(/\s+/g, ' ');
    if (value.length < 2) return;
    const same = ticks().find((tick) => tick.value.toLowerCase() === value.toLowerCase());
    if (same) { same.checked = true; return; }
    const tick = el('input', '', { type: 'checkbox', value });
    tick.checked = true;
    list.append(el('label', [tick, value], { class: 'chip' }));
  };
  const take = () => { put(box.value); box.value = ''; };
  add.addEventListener('click', () => { take(); box.focus(); });
  box.addEventListener('keydown', (event) => { if (event.key === 'Enter' && box.value.trim()) { event.preventDefault(); take(); } });
  return { put, take, empty: () => ticks().length === 0, values: () => ticks().filter((tick) => tick.checked).map((tick) => tick.value) };
}
const titles = chipField('titles');
const avoid = chipField('avoid');

/** Job titles a search can find: "Front-End Developer (React.js) | Remote" becomes "Front-End Developer". */
const suggestedTitles = (from: Resume) => [from.basics?.label, ...(from.work ?? []).map((job) => job.position)]
  .map((title) => (title ?? '').replace(/\(.*?\)/g, ' ').split(/[|,/·•–—]| - | at /)[0]!.trim()).filter((title) => title.length >= 3 && title.length <= 60);

function openSearch() {
  if (resume && titles.empty()) for (const title of [...new Set(suggestedTitles(resume))].slice(0, 4)) titles.put(title);
  showPane('basic');
  show(2);
}
function showPane(name: 'basic' | 'filters') {
  for (const pane of ['basic', 'filters']) {
    byId(`pane-${pane}`).hidden = pane !== name;
    byId(`tab-${pane}`).setAttribute('aria-pressed', String(pane === name));
  }
}
byId('tab-basic').addEventListener('click', () => showPane('basic'));
byId('tab-filters').addEventListener('click', () => showPane('filters'));
byId('back').addEventListener('click', () => show(1));

byId('search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  titles.take(); avoid.take(); // typed but not added yet
  const wanted = titles.values();
  const note = byId('search-note');
  if (!wanted.length || wanted.length > MAX_TITLES) {
    showPane('basic');
    note.textContent = wanted.length ? `Pick up to ${MAX_TITLES} job titles.` : 'Add at least one job title.';
    return;
  }
  void act(byId<HTMLButtonElement>('search-next'), note, 'Saving your search…', async () => {
    const pay = Number(input('pay').value) || null;
    const settings = { location: input('where').value.trim(), workMode: input('mode').value, minScore: Number(input('score').value), exclude: avoid.values(),
      minPay: pay, payCurrency: pay ? input('currency').value : null, includeUnstatedPay: !input('pay-only').checked };
    for (const [title, id] of saved) if (!wanted.includes(title)) { await api(`/api/v1/saved-searches/${id}`, 'DELETE'); saved.delete(title); }
    for (const title of wanted) {
      const id = saved.get(title);
      if (id) await api(`/api/v1/saved-searches/${id}`, 'PATCH', settings);
      else saved.set(title, (await api<{ data: SavedSearch }>('/api/v1/saved-searches', 'POST', { name: title, query: title, ...settings })).data.id);
    }
    void findMatches();
    return '';
  });
});

// ---- Step 3: the first matches

async function findMatches() {
  show(3, 'finding');
  const minimum = input('score').value;
  let title = '', text = '', matches: Recommendation[] = [];
  try {
    const pass = (await api<{ data: PassResult }>('/api/v1/recommendations/refresh', 'POST', {})).data;
    const found = await api<{ data: Recommendation[]; pagination: { total: number } }>(`/api/v1/recommendations?limit=5&minScore=${minimum}`);
    matches = found.data;
    if (matches.length) [title, text] = [`${found.pagination.total} ${found.pagination.total === 1 ? 'match' : 'matches'} for you`, 'Best first. JobPilot keeps looking and adds new ones to your queue.'];
    else if (pass.aiStoppedBecause === 'PROFILE_EMPTY') [title, text] = ['Your search is saved', 'JobPilot judges fit from your resume, so matches start once you add it.'];
    else if (pass.candidates) [title, text] = ['No strong matches yet', `JobPilot checked ${pass.candidates.toLocaleString()} ${pass.candidates === 1 ? 'job' : 'jobs'} and none scored ${minimum} or more. Try a lower score under Filters, or other titles.`];
    else [title, text] = ['No matches for this search yet', 'No open job fits it right now. Shorter titles or a wider location usually find more. JobPilot keeps looking.'];
  } catch (error) { [title, text] = ['Your search is saved', `The first matches could not be loaded: ${messageOf(error)} JobPilot keeps looking in the background.`]; }
  byId('found-title').textContent = title;
  byId('found-text').textContent = text;
  byId('matches').replaceChildren(...matches.map((job) => el('li', [
    el('span', `${job.score}/10${job.method === 'AI' ? '' : ' est.'}`, { class: `score${job.method === 'AI' ? '' : ' estimate'}`, ...(job.method === 'AI' ? {} : { title: 'Estimate from matching words' }) }),
    el('span', [el('strong', job.title), el('span', [job.company, job.location].filter(Boolean).join(' · '), { class: 'muted' })]),
  ])));
  byId('see-all').hidden = !matches.length;
  byId('change').hidden = hadSearches;
  byId('searched').hidden = matches.length > 0 || !saved.size;
  byId('searched-for').replaceChildren(...[...saved.keys(), input('where').value.trim()].filter(Boolean).map((word) => el('span', word, { class: 'chip' })));
  show(3, 'found');
}
byId('change').addEventListener('click', () => openSearch());

byId('skip').addEventListener('click', () => {
  try { localStorage.setItem('jobpilot.setup', 'later'); } catch { /* storage is off: the overview brings them back here */ }
  location.assign('/dashboard');
});

void start(async () => {
  const { data } = await api<{ data: Dashboard }>('/api/v1/dashboard');
  hadSearches = data.queue.savedSearches > 0;
  if (data.resume.exists && hadSearches) { location.replace('/dashboard'); return new Promise<void>(() => {}); }
  if (data.resume.exists) { resume = (await api<{ data: StoredResume | null }>('/api/v1/resume')).data?.resume ?? null; openSearch(); }
  else show(1, 'cv-choose');
});
