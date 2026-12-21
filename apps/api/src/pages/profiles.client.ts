/** Browser script of the Profiles page (resume.ts). Only `import type` works here: nothing is bundled. */

interface Fact { id: string; key: string; value: string }
interface CvFile { id: string; originalName: string }
interface Profile { id: string; name: string; version: number; updatedAt: string; facts: Array<Fact & { presentationOverride: string | null }>; cvDocuments: CvFile[] }

const { byId, el, api, act, start, day } = app;
const status = byId('profile-status');

/** Ticked items in the profile's own order first (its first CV is the one attached), then newly ticked ones. */
const picked = (box: HTMLElement, current: string[]) => {
  const ticked = [...box.querySelectorAll<HTMLInputElement>('input:checked')].map((input) => input.value);
  return [...current.filter((id) => ticked.includes(id)), ...ticked.filter((id) => !current.includes(id))];
};

function choices(legend: string, items: Array<{ id: string; text: string }>, chosen: string[], empty: string) {
  const box = el('fieldset', el('legend', legend));
  box.append(...(items.length ? items.map((item) => el('label', [el('input', '', { type: 'checkbox', value: item.id, ...(chosen.includes(item.id) ? { checked: '' } : {}) }), item.text], { class: 'check' }))
    : [el('p', empty, { class: 'muted' })]));
  return box;
}

function profileCard(profile: Profile, facts: Fact[], cvs: CvFile[]) {
  const note = el('p', '', { role: 'status' });
  const name = el('input', '', { id: 'name-' + profile.id, maxlength: '80', value: profile.name });
  const factIds = profile.facts.map((fact) => fact.id), cvIds = profile.cvDocuments.map((cv) => cv.id);
  const factBox = choices('Facts', facts.map((fact) => ({ id: fact.id, text: fact.key + ': ' + fact.value })), factIds, 'No facts yet. Add them on a job page.');
  const cvBox = choices('CV files (the first ticked is attached)', cvs.map((cv) => ({ id: cv.id, text: cv.originalName })), cvIds, 'No CV files yet. Upload one under CV files.');
  const save = el('button', 'Save', { type: 'button' });
  const archive = el('button', 'Archive', { type: 'button', class: 'secondary', 'aria-label': 'Archive ' + profile.name });
  save.addEventListener('click', () => void act(save, note, 'Saving…', async () => {
    const overrides = new Map(profile.facts.map((fact) => [fact.id, fact.presentationOverride]));
    const saved = (await api<{ data: Profile }>('/api/v1/candidate-profiles/' + encodeURIComponent(profile.id), 'PATCH', {
      name: name.value, facts: picked(factBox, factIds).map((factId) => ({ factId, presentationOverride: overrides.get(factId) ?? null })), cvDocumentIds: picked(cvBox, cvIds) })).data;
    await load(); // redraws this card, so the result goes in the page's status line
    status.textContent = 'Saved ' + saved.name + ' · version ' + saved.version + '.';
    return '';
  }));
  archive.addEventListener('click', () => {
    if (!confirm('Archive ' + profile.name + '? Jobs already using it keep it; you can no longer choose it.')) return;
    void act(archive, note, 'Archiving…', async () => {
      await api('/api/v1/candidate-profiles/' + encodeURIComponent(profile.id), 'DELETE');
      await load();
      status.textContent = 'Archived ' + profile.name + '.';
      return '';
    });
  });
  const summary = el('summary', [el('strong', profile.name), ` · version ${profile.version} · ${profile.facts.length} facts · ${profile.cvDocuments.length} CVs · changed ${day(profile.updatedAt)}`]);
  return el('details', [summary, el('label', 'Name', { for: name.id }), name, factBox, cvBox, el('p', [save, ' ', archive], { class: 'actions' }), note]);
}

async function load() {
  const [list, facts, cvs] = await Promise.all([api<{ data: Array<{ id: string }> }>('/api/v1/candidate-profiles'),
    api<{ data: Fact[] }>('/api/v1/profile/facts'), api<{ data: CvFile[] }>('/api/v1/profile/cv')]);
  const profiles = await Promise.all(list.data.map(async ({ id }) => (await api<{ data: Profile }>('/api/v1/candidate-profiles/' + encodeURIComponent(id))).data));
  byId('profiles').replaceChildren(...(profiles.length ? profiles.map((profile) => profileCard(profile, facts.data, cvs.data))
    : [el('p', 'No profiles yet. Create one above, or add your resume or a CV and JobPilot makes "My resume" for you.', { class: 'muted' })]));
}

byId<HTMLButtonElement>('profile-create').addEventListener('click', () => {
  const name = byId<HTMLInputElement>('profile-name');
  void act(byId<HTMLButtonElement>('profile-create'), status, 'Creating…', async () => {
    if (!name.value.trim()) throw new Error('Enter a name for the profile.');
    const created = (await api<{ data: Profile }>('/api/v1/candidate-profiles', 'POST', { name: name.value, facts: [], cvDocumentIds: [] })).data;
    name.value = '';
    await load();
    return 'Created ' + created.name + '. Open it below to choose its facts and CV.';
  });
});

void start(load);
