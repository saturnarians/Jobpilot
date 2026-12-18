/** Browser script of the CV files page (resume.ts). Only `import type` works here: nothing is bundled. */
import type { Resume } from '../../../../packages/resume/src/resume.ts';
import type { StoredResume } from '../../../../packages/resume/src/resume-service.ts';
import type { CvImportPreview } from '../../../../packages/cv-import/src/cv-import-service.ts';

/** CvStorageService.list() and upload() return loose records, so their shape is written down here. */
interface CvFile { id: string; originalName: string; mimeType: string; sizeBytes: number; pdfAvailable: boolean; pdfName: string }

const { byId, el, api, act, start, messageOf } = app;
const button = (id: string) => byId<HTMLButtonElement>(id);
const cvStatus = byId('cv-status');

function cvRow(cv: CvFile) {
  const item = el('li');
  item.append(el('strong', cv.originalName), ' · ' + Math.max(1, Math.round(cv.sizeBytes / 1024)) + ' KB · ');
  const link = (text: string, format: string) => el('a', text, { href: '/api/v1/profile/cv/' + encodeURIComponent(cv.id) + '/download?format=' + format, download: '' });
  item.append(cv.pdfAvailable ? link('Download PDF', 'pdf') : el('span', 'No PDF copy', { class: 'muted' }));
  if (cv.mimeType !== 'application/pdf') item.append(' · ', link('Download original', 'original'));
  const remove = el('button', 'Delete', { type: 'button', class: 'secondary', 'aria-label': 'Delete ' + cv.originalName });
  const fill = el('button', 'Fill my resume from this CV', { type: 'button', class: 'secondary' });
  item.append(el('p', [fill, ' ', remove], { class: 'actions' }));
  fill.addEventListener('click', () => previewImport(cv.id, fill));
  remove.addEventListener('click', () => {
    if (!confirm('Delete ' + cv.originalName + '? Profiles that use it will stop attaching it.')) return;
    void act(remove, cvStatus, 'Deleting…', async () => {
      await api('/api/v1/profile/cv/' + encodeURIComponent(cv.id), 'DELETE');
      await loadCvs();
      return 'Deleted ' + cv.originalName + '.';
    });
  });
  return item;
}

async function loadCvs() {
  const files = (await api<{ data: CvFile[] }>('/api/v1/profile/cv')).data;
  byId('cv-list').replaceChildren(...(files.length ? files.map(cvRow) : [el('li', 'No CV uploaded yet.', { class: 'muted' })]));
}

button('cv-upload').addEventListener('click', () => {
  const picker = byId<HTMLInputElement>('cv-file');
  const file = picker.files?.[0];
  if (!file) { cvStatus.textContent = 'Choose a file first.'; return; }
  if (file.size > 5 * 1024 * 1024) { cvStatus.textContent = 'That file is over 5 MB.'; return; }
  void act(button('cv-upload'), cvStatus, /[.]docx?$/i.test(file.name) ? 'Uploading, scanning and turning it into a PDF…' : 'Uploading and scanning…', async () => {
    const response = await fetch('/api/v1/profile/cv', { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: file });
    const result = await response.json().catch(() => ({})) as { data?: CvFile; error?: { message: string } };
    if (!response.ok || !result.data) throw new Error(result.error?.message || 'Upload failed.');
    picker.value = '';
    await loadCvs();
    return 'Uploaded ' + result.data.originalName + '.' + (result.data.pdfAvailable ? ' Applications will use ' + result.data.pdfName + '.' : '');
  });
});

// ---- Fill the resume from a CV (docs/features/cv-import.md)

let importState: { cvId: string; version: number; useAi: boolean } | null = null;
const MODES = {
  basics: [['fill', 'Fill only details I have not entered'], ['replace', 'Use the CV where it has a value'], ['keep', 'Keep mine']],
  list: [['add', 'Add entries I do not have yet'], ['replace', 'Replace mine with the CV list'], ['keep', 'Keep mine']],
} as const;

const previewImport = (cvId: string, trigger: HTMLButtonElement, useAi = false) => act(trigger, cvStatus, useAi ? 'Reading your CV with AI…' : 'Reading your CV…', async () => {
  const preview = (await api<{ data: CvImportPreview }>('/api/v1/resume/import/preview', 'POST', { cvId, useAi })).data;
  const { reader } = preview;
  importState = { cvId, version: preview.version, useAi: reader.kind === 'AI' };
  byId('cv-import-how').textContent = reader.kind === 'AI'
    ? 'Your AI model read this CV; anything not found in the CV was left out. Check each section. Nothing is saved until you press Apply.'
    : (reader.problem ? reader.problem + ' ' : '') + 'JobPilot read your CV with simple rules (no AI, nothing leaves this server). Check each section: CVs with columns, tables or icons are read less reliably. Nothing is saved until you press Apply.';
  byId('cv-import-ai').hidden = !(reader.aiAvailable && reader.kind !== 'AI');
  showImport(preview);
  return '';
});

function showImport(preview: CvImportPreview) {
  const { report } = preview;
  byId('cv-import-name').textContent = preview.source.name;
  const warning = byId('cv-import-warning');
  warning.hidden = !(report.headingsFound === 0 || report.unplaced > 5);
  warning.textContent = report.headingsFound === 0 ? 'No section headings were found, so only your name and contact details could be read.'
    : report.unplaced + ' lines could not be placed. Check the sections below and add anything missing to your resume.';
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
    const select = el('select', '', { id, 'data-section': section.key });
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
  const choices = Object.fromEntries([...document.querySelectorAll<HTMLSelectElement>('#cv-import-sections select')].map((select) => [select.dataset.section, select.value]));
  const apply = button('cv-import-apply');
  apply.disabled = true;
  byId('cv-import-note').textContent = '';
  try {
    const saved = (await api<{ data: StoredResume }>('/api/v1/resume/import/apply', 'POST', { ...importState, choices })).data;
    byId('cv-import').hidden = true;
    importState = null;
    cvStatus.replaceChildren('Your resume was updated from your CV (version ' + saved.version + '). ', el('a', 'Check your resume', { href: '/resume' }));
    cvStatus.scrollIntoView({ block: 'center' });
  } catch (error) { byId('cv-import-note').textContent = messageOf(error); }
  finally { apply.disabled = false; }
});
button('cv-import-ai-button').addEventListener('click', () => { if (importState) void previewImport(importState.cvId, button('cv-import-ai-button'), true); });

button('import').addEventListener('click', () => {
  const note = byId('import-note');
  let resume: Resume;
  try { resume = JSON.parse(byId<HTMLTextAreaElement>('import-json').value) as Resume; } catch { note.textContent = 'That is not valid JSON.'; return; }
  // Without this, any other JSON would be saved as an empty resume.
  if (!resume?.basics && !resume?.work && !resume?.education && !resume?.skills && !resume?.projects) { note.textContent = 'That is not a JSON Resume: it has no basics, work, education, skills or projects.'; return; }
  if (!confirm('Replace your whole resume with this one? Download a copy first if you want to keep the current one.')) return;
  void act(button('import'), note, 'Saving…', async () => {
    const current = (await api<{ data: StoredResume | null }>('/api/v1/resume')).data;
    const saved = (await api<{ data: StoredResume }>('/api/v1/resume', 'PUT', current ? { resume, expectedVersion: current.version } : { resume })).data;
    byId<HTMLTextAreaElement>('import-json').value = '';
    return 'Your resume was replaced · version ' + saved.version;
  });
});

void start(loadCvs);
