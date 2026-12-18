/**
 * Browser script of the resume page (resume.ts). Type-checked here; clientScript() in layout.ts strips the types and
 * puts it inline in the page. Only `import type` works: nothing is bundled, so a real import would fail in the browser.
 */
import type { Resume } from '../../../../packages/resume/src/resume.ts';
import type { StoredResume } from '../../../../packages/resume/src/resume-service.ts';
import type { CvImportPreview } from '../../../../packages/cv-import/src/cv-import-service.ts';

type Job = NonNullable<Resume['work']>[number];
type School = NonNullable<Resume['education']>[number];
/** A fieldset for one entry; read() gives back what the user typed in it. */
type Block<T> = HTMLFieldSetElement & { read(): T };
/** Every API answer: data on success, error otherwise. */
interface Reply<T> { data: T; error?: { code: string; message: string } }
/** CvStorageService.list() and upload() return loose records, so their shape is written down here. */
interface CvFile { id: string; originalName: string; mimeType: string; sizeBytes: number; pdfAvailable: boolean; pdfName: string }

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => byId<HTMLButtonElement>(id);
const input = (id: string) => byId<HTMLInputElement | HTMLTextAreaElement>(id);
const reply = async <T>(response: Response) => await response.json() as Reply<T>;
const messageOf = (error: unknown, fallback: string) => error instanceof Error && error.message || fallback;
const postJson = (url: string, body: unknown, method = 'POST') => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string | null, attributes: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

// ---- Resume editor

const statusNode = byId('status');
const form = byId<HTMLFormElement>('resume-form');
let version = 0;
/** The resume in the form. Saving replaces the whole resume, so read() starts from this to keep what the form does not show. */
let shown: Resume = {};

function field(parent: HTMLElement, label: string, value: string | undefined, attributes: Record<string, string>, tag: 'input' | 'textarea' = 'input') {
  const id = 'f' + Math.random().toString(36).slice(2);
  parent.append(el('label', label, { for: id }));
  const node = el(tag, null, { id, ...attributes });
  node.value = value || '';
  parent.append(node);
  return node;
}

function removeButton(box: HTMLElement) {
  const remove = el('button', 'Remove', { type: 'button' });
  remove.addEventListener('click', () => box.remove());
  return remove;
}

function workBlock(job: Job): Block<Job> {
  const box = el('fieldset', null, { class: 'entry' });
  box.append(el('legend', 'Job'));
  const name = field(box, 'Company', job.name, { maxlength: '200' });
  const position = field(box, 'Title', job.position, { maxlength: '200' });
  const startDate = field(box, 'Start (YYYY-MM)', job.startDate, { maxlength: '10', placeholder: '2022-03' });
  const endDate = field(box, 'End (blank if current)', job.endDate, { maxlength: '10' });
  const highlights = field(box, 'Highlights (one per line)', (job.highlights || []).join('\n'), { rows: '4', maxlength: '20000' }, 'textarea');
  box.append(removeButton(box));
  return Object.assign(box, { read: () => ({
    ...job, name: name.value, position: position.value, startDate: startDate.value, endDate: endDate.value,
    highlights: highlights.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
  }) });
}

function educationBlock(school: School): Block<School> {
  const box = el('fieldset', null, { class: 'entry' });
  box.append(el('legend', 'Education'));
  const institution = field(box, 'Institution', school.institution, { maxlength: '200' });
  const studyType = field(box, 'Degree', school.studyType, { maxlength: '200' });
  const area = field(box, 'Field of study', school.area, { maxlength: '200' });
  const endDate = field(box, 'Finished (YYYY)', school.endDate, { maxlength: '10' });
  box.append(removeButton(box));
  return Object.assign(box, { read: () => ({ ...school, institution: institution.value, studyType: studyType.value, area: area.value, endDate: endDate.value }) });
}

const isNetwork = (network: string) => (item: { network?: string }) => (item.network || '').toLowerCase() === network.toLowerCase();
const profileUrl = (resume: Resume, network: string) => resume.basics?.profiles?.find(isNetwork(network))?.url;

function show(resume: Resume) {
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
  byId('work').replaceChildren(...(resume.work || []).map(workBlock));
  byId('education').replaceChildren(...(resume.education || []).map(educationBlock));
  input('skills').value = (resume.skills || []).map((skill) => skill.name + (skill.keywords?.length ? ': ' + skill.keywords.join(', ') : '')).join('\n');
  shown = resume;
}

function read(): Resume {
  const value = (id: string) => input(id).value.trim();
  const profiles = [...(shown.basics?.profiles || [])];
  for (const [network, url] of [['LinkedIn', value('b-linkedin')], ['GitHub', value('b-github')]] as const) {
    if (url === (profileUrl(shown, network) || '')) continue;
    const index = profiles.findIndex(isNetwork(network));
    profiles.splice(index < 0 ? profiles.length : index, index < 0 ? 0 : 1, ...(url ? [{ network, url }] : []));
  }
  // The region and street address belong to the old city, so a new city drops them.
  const place = shown.basics?.location;
  const city = value('b-city');
  return {
    ...shown,
    basics: {
      ...shown.basics,
      name: value('b-name'), label: value('b-label'), email: value('b-email'), phone: value('b-phone'), url: value('b-url'), summary: value('b-summary'),
      location: { ...(!place?.city || place.city === city ? place : {}), city, countryCode: value('b-country') }, profiles,
    },
    work: [...document.querySelectorAll<Block<Job>>('#work fieldset')].map((box) => box.read()),
    education: [...document.querySelectorAll<Block<School>>('#education fieldset')].map((box) => box.read()),
    skills: value('skills').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const [name = '', ...keywords] = line.split(':');
      return { ...shown.skills?.find((skill) => skill.name === name.trim()), name: name.trim(), keywords: keywords.join(':').split(',').map((word) => word.trim()).filter(Boolean) };
    }),
  };
}

async function load() {
  try {
    const response = await fetch('/api/v1/resume');
    if (response.status === 401) { location.replace('/login'); return; }
    const stored = (await reply<StoredResume | null>(response)).data;
    version = stored ? stored.version : 0;
    show(stored ? stored.resume : {});
    form.hidden = false;
    statusNode.textContent = stored ? 'Version ' + stored.version + ' · saved ' + new Date(stored.updatedAt).toLocaleString() : 'No resume yet. Fill in the form and save.';
  } catch { statusNode.textContent = 'Could not load your resume.'; }
}

button('add-work').addEventListener('click', () => byId('work').append(workBlock({})));
button('add-education').addEventListener('click', () => byId('education').append(educationBlock({})));
button('import').addEventListener('click', () => {
  try {
    show(JSON.parse(input('import-json').value) as Resume);
    statusNode.textContent = 'Imported into the form. Review it, then save.';
  } catch { statusNode.textContent = 'That is not valid JSON.'; }
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const save = button('save');
  save.disabled = true;
  statusNode.textContent = 'Saving…';
  try {
    const response = await postJson('/api/v1/resume', version ? { resume: read(), expectedVersion: version } : { resume: read() }, 'PUT');
    const result = await reply<StoredResume>(response);
    if (response.status === 409) { statusNode.textContent = 'This resume was changed on another device. Reload the page to get the latest version before saving.'; return; }
    if (!response.ok) throw new Error(result.error?.message || 'Could not save.');
    version = result.data.version;
    shown = result.data.resume;
    statusNode.textContent = 'Saved · version ' + version;
  } catch (error) { statusNode.textContent = messageOf(error, 'Could not save.'); }
  finally { save.disabled = false; }
});

// ---- CV files

const cvStatus = byId('cv-status');

function cvRow(cv: CvFile) {
  const item = el('li');
  item.append(el('strong', cv.originalName), ' · ' + Math.max(1, Math.round(cv.sizeBytes / 1024)) + ' KB · ');
  const link = (text: string, format: string) => el('a', text, { href: '/api/v1/profile/cv/' + encodeURIComponent(cv.id) + '/download?format=' + format, download: '' });
  item.append(cv.pdfAvailable ? link('Download PDF', 'pdf') : el('span', 'No PDF copy', { class: 'muted' }));
  if (cv.mimeType !== 'application/pdf') item.append(' · ', link('Download original', 'original'));
  const remove = el('button', 'Delete', { type: 'button', class: 'secondary', 'aria-label': 'Delete ' + cv.originalName });
  const fill = el('button', 'Fill my resume from this CV', { type: 'button', class: 'secondary' });
  item.append(' ', remove, ' ', fill);
  fill.addEventListener('click', () => previewImport(cv.id, fill));
  remove.addEventListener('click', async () => {
    if (!confirm('Delete ' + cv.originalName + '? Profiles that use it will stop attaching it.')) return;
    remove.disabled = true;
    try {
      const response = await fetch('/api/v1/profile/cv/' + encodeURIComponent(cv.id), { method: 'DELETE' });
      if (!response.ok) throw new Error((await reply<null>(response)).error?.message);
      cvStatus.textContent = 'Deleted ' + cv.originalName + '.';
      loadCvs();
    } catch (error) { cvStatus.textContent = messageOf(error, 'Could not delete this CV.'); remove.disabled = false; }
  });
  return item;
}

async function loadCvs() {
  try {
    const response = await fetch('/api/v1/profile/cv');
    if (!response.ok) return;
    const files = (await reply<CvFile[]>(response)).data;
    const list = byId('cv-list');
    list.replaceChildren(...files.map(cvRow));
    if (!files.length) list.append(el('li', 'No CV uploaded yet.', { class: 'muted' }));
  } catch { /* the list stays as it was */ }
}

button('cv-upload').addEventListener('click', async () => {
  const picker = byId<HTMLInputElement>('cv-file');
  const file = picker.files?.[0];
  if (!file) { cvStatus.textContent = 'Choose a file first.'; return; }
  if (file.size > 5 * 1024 * 1024) { cvStatus.textContent = 'That file is over 5 MB.'; return; }
  const upload = button('cv-upload');
  upload.disabled = true;
  cvStatus.textContent = /[.]docx?$/i.test(file.name) ? 'Uploading, scanning and turning it into a PDF…' : 'Uploading and scanning…';
  try {
    const response = await fetch('/api/v1/profile/cv', { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: file });
    const result = await reply<CvFile>(response);
    if (!response.ok) throw new Error(result.error?.message);
    picker.value = '';
    cvStatus.textContent = 'Uploaded ' + result.data.originalName + '.' + (result.data.pdfAvailable ? ' Applications will use ' + result.data.pdfName + '.' : '');
    loadCvs();
  } catch (error) { cvStatus.textContent = messageOf(error, 'Upload failed.'); }
  finally { upload.disabled = false; }
});

// ---- Fill the resume from a CV (docs/features/cv-import.md)

let importState: { cvId: string; version: number; useAi: boolean } | null = null;
const MODES = {
  basics: [['fill', 'Fill only details I have not entered'], ['replace', 'Use the CV where it has a value'], ['keep', 'Keep mine']],
  list: [['add', 'Add entries I do not have yet'], ['replace', 'Replace mine with the CV list'], ['keep', 'Keep mine']],
} as const;

async function previewImport(cvId: string, trigger: HTMLButtonElement, useAi = false) {
  trigger.disabled = true;
  cvStatus.textContent = useAi ? 'Reading your CV with AI…' : 'Reading your CV…';
  try {
    const response = await postJson('/api/v1/resume/import/preview', { cvId, useAi });
    const result = await reply<CvImportPreview>(response);
    if (!response.ok) throw new Error(result.error?.message);
    const { reader } = result.data;
    importState = { cvId, version: result.data.version, useAi: reader.kind === 'AI' };
    showImport(result.data);
    byId('cv-import-how').textContent = reader.kind === 'AI'
      ? 'Your AI model read this CV; anything not found in the CV was left out. Check each section. Nothing is saved until you press Apply.'
      : (reader.problem ? reader.problem + ' ' : '') + 'JobPilot read your CV with simple rules (no AI, nothing leaves this server). Check each section: CVs with columns, tables or icons are read less reliably. Nothing is saved until you press Apply.';
    byId('cv-import-ai').hidden = !(reader.aiAvailable && reader.kind !== 'AI');
    cvStatus.textContent = '';
  } catch (error) { cvStatus.textContent = messageOf(error, 'Could not read this CV.'); }
  finally { trigger.disabled = false; }
}

function showImport(preview: CvImportPreview) {
  const { report } = preview;
  byId('cv-import-name').textContent = preview.source.name;
  const warning = byId('cv-import-warning');
  warning.hidden = !(report.headingsFound === 0 || report.unplaced > 5);
  warning.textContent = report.headingsFound === 0 ? 'No section headings were found, so only your name and contact details could be read.'
    : report.unplaced + ' lines could not be placed. Check the sections below and add anything missing in the editor.';
  byId('cv-import-left-list').replaceChildren(...report.notImported.map((line) => el('li', line)));
  byId('cv-import-left').hidden = !report.notImported.length;
  const holder = byId('cv-import-sections');
  holder.replaceChildren();
  for (const section of preview.sections) {
    if (!section.found) continue;
    const box = el('fieldset');
    const counts = section.key === 'skills' ? section.found + ' groups found, ' + section.added + ' new skills'
      : section.key === 'basics' ? section.found + ' details found, ' + section.added + ' you have not entered'
      : section.found + ' found, ' + section.current + ' in your resume, ' + section.added + ' new';
    const list = el('ul');
    list.append(...section.preview.map((line) => el('li', line)));
    box.append(el('legend', section.label), el('p', counts, { class: 'muted' }), list);
    for (const difference of section.differences || []) box.append(el('p', 'CV says ' + difference.cv + ' for ' + difference.field + '; you have ' + difference.current + '.', { class: 'muted' }));
    const id = 'cv-import-' + section.key;
    const select = el('select', null, { id, 'data-section': section.key });
    for (const [value, text] of section.key === 'basics' ? MODES.basics : MODES.list) select.append(el('option', text, { value }));
    select.value = preview.choices[section.key];
    box.append(el('label', 'What to do', { for: id }), select);
    holder.append(box);
  }
  const panel = byId('cv-import');
  panel.hidden = false;
  const heading = byId('cv-import-heading');
  heading.setAttribute('tabindex', '-1');
  heading.focus();
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

button('cv-import-cancel').addEventListener('click', () => { byId('cv-import').hidden = true; importState = null; });
button('cv-import-apply').addEventListener('click', async () => {
  if (!importState) return;
  const apply = button('cv-import-apply');
  apply.disabled = true;
  const choices = Object.fromEntries([...document.querySelectorAll<HTMLSelectElement>('#cv-import-sections select')].map((select) => [select.dataset.section, select.value]));
  try {
    const response = await postJson('/api/v1/resume/import/apply', { ...importState, choices });
    const result = await reply<StoredResume>(response);
    if (!response.ok) throw new Error(result.error?.message);
    byId('cv-import').hidden = true;
    importState = null;
    cvStatus.textContent = 'Your resume was updated from your CV (version ' + result.data.version + '). Check it below.';
    load();
  } catch (error) { cvStatus.textContent = messageOf(error, 'Could not update your resume.'); }
  finally { apply.disabled = false; }
});
button('cv-import-ai-button').addEventListener('click', () => { if (importState) previewImport(importState.cvId, button('cv-import-ai-button'), true); });

load();
loadCvs();
