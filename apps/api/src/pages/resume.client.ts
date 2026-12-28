/**
 * Browser script of the pages that edit the resume (resume.ts). Each page shows some parts of it; saving sends the whole
 * resume back with the parts that are not on the page unchanged. Only `import type` works here: nothing is bundled.
 */
import type { Resume } from '../../../../packages/resume/src/resume.ts';
import type { StoredResume } from '../../../../packages/resume/src/resume-service.ts';
import type { SavedSearch } from '../../../../packages/scoring/src/scoring-service.ts';

type ListKey = 'work' | 'education' | 'projects' | 'certificates' | 'languages';
type Entry<K extends ListKey> = NonNullable<Resume[K]>[number];
/** One box of an entry. area: a larger box; lines: a larger box holding a list, one item per line. */
interface Field<K extends ListKey> { key: keyof Entry<K> & string; label: string; attributes?: Record<string, string>; kind?: 'area' | 'lines' }
/** One entry, folded up until opened; read() gives back what the user typed in it. */
type Block<K extends ListKey> = HTMLDetailsElement & { read(): Entry<K> };

const { byId, el, api, act, start } = app;
const input = (id: string) => byId<HTMLInputElement | HTMLTextAreaElement>(id);
const has = (id: string) => document.getElementById(id) !== null;
const form = byId<HTMLFormElement>('resume-form');
const statusNode = byId('status');
let version = 0;
/** The saved resume. Saving replaces the whole resume, so read() starts from this to keep what the page does not show. */
let shown: Resume = {};
/** True while the page holds edits that are not saved. */
let edited = false;

const SHORT = { maxlength: '200' };
const DATE = { maxlength: '10', placeholder: '2022-03' };
const LINK = { type: 'url', maxlength: '1000' };
const SECTIONS: { [K in ListKey]: { noun: string; title: Array<keyof Entry<K> & string>; fields: Field<K>[] } } = {
  work: { noun: 'job', title: ['position', 'name'], fields: [
    { key: 'name', label: 'Company', attributes: SHORT }, { key: 'position', label: 'Title', attributes: SHORT }, { key: 'location', label: 'Location', attributes: SHORT },
    { key: 'startDate', label: 'Start (YYYY-MM)', attributes: DATE }, { key: 'endDate', label: 'End (blank if current)', attributes: { maxlength: '10' } },
    { key: 'summary', label: 'Summary', kind: 'area' }, { key: 'highlights', label: 'Highlights (one per line)', kind: 'lines' }] },
  education: { noun: 'education', title: ['studyType', 'institution'], fields: [
    { key: 'institution', label: 'Institution', attributes: SHORT }, { key: 'studyType', label: 'Degree', attributes: SHORT },
    { key: 'area', label: 'Field of study', attributes: SHORT }, { key: 'endDate', label: 'Finished (YYYY)', attributes: { maxlength: '10' } }] },
  projects: { noun: 'project', title: ['name'], fields: [
    { key: 'name', label: 'Name', attributes: SHORT }, { key: 'summary', label: 'Description', kind: 'area' },
    { key: 'url', label: 'Link', attributes: LINK }, { key: 'highlights', label: 'Highlights (one per line)', kind: 'lines' }] },
  certificates: { noun: 'certificate', title: ['name', 'issuer'], fields: [
    { key: 'name', label: 'Name', attributes: SHORT }, { key: 'issuer', label: 'Issued by', attributes: SHORT }, { key: 'date', label: 'Date (YYYY-MM)', attributes: DATE }] },
  languages: { noun: 'language', title: ['language', 'fluency'], fields: [
    { key: 'language', label: 'Language', attributes: { maxlength: '60' } }, { key: 'fluency', label: 'Level', attributes: { maxlength: '60', placeholder: 'e.g. Native, Fluent, Basic' } }] },
};
const LIST_KEYS = (Object.keys(SECTIONS) as ListKey[]).filter(has);

function entryBlock<K extends ListKey>(section: K, entry: Entry<K>, open: boolean): Block<K> {
  const { noun, title, fields } = SECTIONS[section];
  const boxes = fields.map(({ key, label, attributes, kind }) => {
    const id = 'f' + Math.random().toString(36).slice(2);
    const node = kind ? el('textarea', '', { id, ...(kind === 'lines' ? { rows: '4', maxlength: '20000' } : { rows: '3', maxlength: '4000' }) }) : el('input', '', { id, ...attributes });
    const value = entry[key] as string | string[] | undefined;
    node.value = Array.isArray(value) ? value.join('\n') : value || '';
    return { key, kind, node, cell: el('div', [el('label', label, { for: id }), node], kind ? { class: 'wide' } : {}) };
  });
  const [summary, legend] = [el('summary'), el('legend', '', { class: 'visually-hidden' })];
  const name = () => {
    const text = title.map((key) => boxes.find((box) => box.key === key)!.node.value.trim()).filter(Boolean).join(', ') || `New ${noun}`;
    summary.textContent = text;
    legend.textContent = text;
  };
  name();
  const remove = el('button', 'Remove', { type: 'button', class: 'secondary' });
  const box = el('details', [summary, el('fieldset', [legend, el('div', boxes.map(({ cell }) => cell), { class: 'form-grid' }), remove])], { class: 'entry' });
  box.open = open;
  box.addEventListener('input', name);
  // The browser cannot point at a wrong value inside a folded entry, so open it.
  box.addEventListener('invalid', () => { box.open = true; }, true);
  remove.addEventListener('click', () => { box.remove(); edited = true; byId('add-' + section).focus(); });
  // Starts from the entry, so details without a box of their own are kept.
  const read = () => ({ ...entry, ...Object.fromEntries(boxes.map(({ key, kind, node }) =>
    [key, kind === 'lines' ? node.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : node.value])) });
  return Object.assign(box, { read });
}

const showEntries = <K extends ListKey>(section: K, resume: Resume) => {
  const list = (resume[section] || []) as Entry<K>[];
  byId(section).replaceChildren(...list.map((entry, index) => Object.assign(entryBlock(section, entry, list.length === 1), { id: `${section}-${index}` })));
};

/** A CV check "Edit" link (#work-2, #b-summary): open that entry and bring the field into view. */
function openFromLink() {
  const target = location.hash.length > 1 ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
  if (!target) return;
  if (target instanceof HTMLDetailsElement) target.open = true;
  target.scrollIntoView({ block: 'center' });
  (target.querySelector<HTMLElement>('input, textarea') ?? target).focus({ preventScroll: true });
}
const readEntries = <K extends ListKey>(section: K) => [...document.querySelectorAll<Block<K>>('#' + section + ' > details')].map((box) => box.read());

const isNetwork = (network: string) => (item: { network?: string }) => (item.network || '').toLowerCase() === network.toLowerCase();
const profileUrl = (resume: Resume, network: string) => resume.basics?.profiles?.find(isNetwork(network))?.url;

function show(resume: Resume) {
  if (has('b-name')) {
    const basics = resume.basics || {};
    const set = (id: string, value: string | undefined) => { input(id).value = value || ''; };
    set('b-name', basics.name);
    set('b-label', basics.label);
    set('b-email', basics.email);
    set('b-phone', basics.phone);
    set('b-city', basics.location?.city);
    set('b-country', basics.location?.countryCode);
    set('b-linkedin', profileUrl(resume, 'linkedin'));
    set('b-github', profileUrl(resume, 'github'));
    set('b-url', basics.url);
    set('b-summary', basics.summary);
  }
  for (const section of LIST_KEYS) showEntries(section, resume);
  if (has('skills')) input('skills').value = (resume.skills || []).map((skill) => skill.name + (skill.keywords?.length ? ': ' + skill.keywords.join(', ') : '')).join('\n');
  shown = resume;
}

function read(): Resume {
  const value = (id: string) => input(id).value.trim();
  const resume: Resume = { ...shown, ...Object.fromEntries(LIST_KEYS.map((section) => [section, readEntries(section)])) };
  if (has('b-name')) {
    const profiles = [...(shown.basics?.profiles || [])];
    for (const [network, url] of [['LinkedIn', value('b-linkedin')], ['GitHub', value('b-github')]] as const) {
      if (url === (profileUrl(shown, network) || '')) continue;
      const index = profiles.findIndex(isNetwork(network));
      profiles.splice(index < 0 ? profiles.length : index, index < 0 ? 0 : 1, ...(url ? [{ network, url }] : []));
    }
    // The region and street address belong to the old city, so a new city drops them.
    const place = shown.basics?.location;
    const city = value('b-city');
    resume.basics = {
      ...shown.basics,
      name: value('b-name'), label: value('b-label'), email: value('b-email'), phone: value('b-phone'), url: value('b-url'), summary: value('b-summary'),
      location: { ...(!place?.city || place.city === city ? place : {}), city, countryCode: value('b-country') }, profiles,
    };
  }
  if (has('skills')) {
    resume.skills = value('skills').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const [name = '', ...keywords] = line.split(':');
      return { ...shown.skills?.find((skill) => skill.name === name.trim()), name: name.trim(), keywords: keywords.join(':').split(',').map((word) => word.trim()).filter(Boolean) };
    });
  }
  return resume;
}

// ---- Remote or local: kept on the saved searches, so this shows theirs and changes all of them.

let where = '';
async function showWhere() {
  const { data, home } = await api<{ data: SavedSearch[]; home: string | null }>('/api/v1/saved-searches');
  const select = byId<HTMLSelectElement>('work-where');
  const modes = [...new Set(data.map((search) => search.workMode))];
  where = modes.length < 2 ? modes[0] ?? '' : 'MIXED';
  select.querySelector('[data-kept]')?.remove();
  if (![...select.options].some((option) => option.value === where)) select.prepend(el('option', 'As set on each saved search', { value: where, 'data-kept': '' }));
  select.querySelector('[value=LOCAL]')!.textContent = home ? `Local only (${home})` : 'Local only';
  select.value = where;
  select.disabled = !data.length;
  byId('work-where-help').textContent = data.length ? 'Changes all your saved searches. Local means on-site and hybrid jobs where each search looks: its own location, or your country.'
    : 'Save a job search under Find jobs first. This then applies to it.';
}
async function saveWhere() {
  const workMode = byId<HTMLSelectElement>('work-where').value;
  if (workMode === where) return showWhere(); // the country may have changed
  const { data, home } = await api<{ data: SavedSearch[]; home: string | null }>('/api/v1/saved-searches');
  if (workMode === 'LOCAL' && !home && data.some((search) => !search.location)) throw new Error('Your details are saved. To look for local jobs, add your country code too.');
  for (const search of data) await api(`/api/v1/saved-searches/${search.id}`, 'PATCH', { workMode });
  await showWhere();
}

for (const section of LIST_KEYS) byId('add-' + section).addEventListener('click', () => {
  const box = entryBlock(section, {}, true);
  byId(section).append(box);
  box.querySelector('input')!.focus();
  edited = true;
});
form.addEventListener('input', () => { edited = true; });
addEventListener('beforeunload', (event) => { if (edited) event.preventDefault(); });
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void act(byId<HTMLButtonElement>('save'), statusNode, 'Saving…', async () => {
    const resume = read();
    edited = false; // anything typed while this is on its way counts as a new edit
    try {
      const saved = (await api<{ data: StoredResume }>('/api/v1/resume', 'PUT', version ? { resume, expectedVersion: version } : { resume })).data;
      version = saved.version;
      shown = saved.resume;
      byId('first').hidden = true;
      if (has('work-where')) await saveWhere();
      return 'Saved · version ' + version;
    } catch (error) { edited = true; throw error; }
  });
});

void start(async () => {
  const stored = (await api<{ data: StoredResume | null }>('/api/v1/resume')).data;
  version = stored ? stored.version : 0;
  show(stored ? stored.resume : {});
  if (has('work-where')) await showWhere();
  byId('first').hidden = stored !== null;
  statusNode.textContent = stored ? 'Version ' + stored.version + ' · saved ' + new Date(stored.updatedAt).toLocaleString() : '';
  openFromLink();
});
