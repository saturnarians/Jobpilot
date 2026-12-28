/** Browser script of the CV check page (resume.ts → renderResumeCheckPage). Only `import type` works here: nothing is bundled. */
import type { CvCheck, Group } from '../../../../packages/ats-cv-check/src/check.ts';
import type { AtsRead } from '../../../../packages/ats-cv-check/src/ats.ts';
import type { Proposal } from '../../../../packages/ats-cv-check/src/autofix-service.ts';

interface CvFile { id: string; originalName: string }

const { byId, el, api, act, start, messageOf } = app;
const status = byId('check-status');

const GROUPS: Record<Group, string> = { IMPACT: 'Impact', BREVITY: 'Brevity', STYLE: 'Style', SECTIONS: 'Sections', SOFT_SKILLS: 'Soft skills' };
const LEVELS = { ENTRY: 'early career', MID: 'mid-level', SENIOR: 'senior' } as const;
function showCheck(check: CvCheck) {
  byId('check-total').textContent = String(check.score);
  byId('check-level').textContent = `Scored as ${LEVELS[check.level]}: ${check.levelReason} The targets for numbers and length follow the level.`;
  byId('check-groups').replaceChildren(...(Object.keys(GROUPS) as Group[]).map((group) => {
    const { points, max } = check.groups[group];
    return el('li', [el('span', GROUPS[group]), el('meter', '', { min: '0', max: String(max), value: String(points), 'aria-label': `${GROUPS[group]} ${points} of ${max}` }),
      el('span', `${Math.round(points)}/${max}`, { class: 'muted' })]);
  }));
  const fixes = check.checks.filter((item) => item.issues.length).sort((a, b) => (b.max - b.points) - (a.max - a.points));
  byId('check-list').replaceChildren(...fixes.map((item) => el('li', [
    el('h3', `${item.title} · ${GROUPS[item.group]} ${item.points}/${item.max}`),
    el('ul', item.issues.map((issue) => {
      const line = el('li', [...(issue.excerpt ? [el('q', issue.excerpt), ' '] : []), issue.fix, ' ',
        el('a', 'Edit', { href: issue.edit, 'aria-label': `Edit: ${issue.fix}` })]);
      if (FIXABLE.test(issue.path)) {
        const fix = el('button', 'Fix it', { type: 'button', class: 'secondary', 'aria-label': `Fix it: ${issue.fix}` });
        fix.addEventListener('click', () => void autofix(line, fix, issue.path));
        line.append(' ', fix);
      }
      return line;
    })),
  ])));
  if (!fixes.length) byId('check-list').replaceChildren(el('li', 'Nothing to fix: every check passed.'));
  byId('check-score').hidden = false;
  byId('check-fixes').hidden = false;
}

/** Points and the summary can be rewritten by AutoFix; other fields are edited by hand. */
const FIXABLE = /^(?:(?:work|projects)\.\d+\.highlights\.\d+|basics\.summary)$/;

/** A proposed fix under its issue: editable, rewritten with an extra detail, accepted or discarded. Nothing is saved before Accept. */
async function autofix(line: HTMLElement, button: HTMLButtonElement, path: string, answer = '') {
  const note = el('p', '', { class: 'muted', role: 'status' });
  line.querySelector('.autofix')?.remove();
  const box = el('div', note, { class: 'autofix' });
  line.append(box);
  await act(button, note, 'Writing a fix…', async () => {
    const { data } = await api<{ data: Proposal }>('/api/v1/cv-check/autofix', 'POST', { path, answer });
    const id = `fix-${path.replace(/\W/g, '-')}`;
    const text = el('textarea', '', { id, rows: '3', maxlength: '1000' });
    text.value = data.proposed;
    const detail = el('input', '', { id: `${id}-detail`, maxlength: '200', placeholder: 'e.g. for 2M transfers a month' });
    detail.value = answer;
    const rewrite = el('button', 'Rewrite with this', { type: 'button', class: 'secondary' });
    const accept = el('button', 'Accept', { type: 'button' });
    const discard = el('button', 'Discard', { type: 'button', class: 'secondary' });
    rewrite.addEventListener('click', () => void autofix(line, rewrite, path, detail.value));
    discard.addEventListener('click', () => box.remove());
    // The list is redrawn with the new score, which removes this box: the outcome goes to the page's status line.
    accept.addEventListener('click', () => void act(accept, status, 'Saving…', async () => {
      const saved = await api<{ data: { check: CvCheck } }>('/api/v1/cv-check/autofix/apply', 'POST', { path, original: data.original, text: text.value, version: data.version });
      showCheck(saved.data.check);
      return 'Saved to your resume.';
    }));
    box.replaceChildren(
      el('label', data.method === 'AI' ? 'Proposed by AI from your own words (edit it if you like)' : 'Proposed fix (edit it if you like)', { for: id }), text,
      ...(data.note ? [el('p', data.note, { class: 'muted' })] : []),
      el('p', data.after.length ? `Still to fix here: ${data.after.map((issue) => issue.fix).join(' ')}` : 'This fixes every issue on this line.', { class: 'muted' }),
      el('label', 'Missing a number or result? Type it, and the fix will use it (optional)', { for: `${id}-detail` }), detail,
      el('p', [accept, ' ', rewrite, ' ', discard], { class: 'actions' }));
    text.focus();
    return '';
  });
}

function showAts(read: AtsRead) {
  byId('check-ats-score').textContent = `${read.source === 'GENERATED' ? 'The CV JobPilot attaches' : read.fileName ?? 'Your file'}: ${read.score}% read correctly`;
  byId('check-ats-items').replaceChildren(...read.items.map((item) => el('li', [el('span', item.ok ? '✓ ' : '✗ ', { 'aria-hidden': 'true' }),
    el('span', item.ok ? 'Read: ' : 'Problem: ', { class: 'visually-hidden' }), item.label, ...(item.detail ? [' · ', el('span', item.detail, { class: 'muted' })] : [])],
    { class: item.ok ? 'ok' : 'problem' })));
  byId('check-ats-text').textContent = read.text || '(no text)';
  byId('check-ats-result').hidden = false;
}

async function readAts(button: HTMLButtonElement, cvId?: string) {
  await act(button, status, 'Reading the file like an ATS…', async () => {
    const { data } = await api<{ data: AtsRead }>('/api/v1/cv-check/ats', 'POST', cvId ? { cvId } : {});
    showAts(data);
    return 'Read.';
  });
}

void start(async () => {
  let check: CvCheck;
  try { check = (await api<{ data: CvCheck }>('/api/v1/cv-check')).data; }
  catch (error) {
    status.replaceChildren(messageOf(error), ' ', el('a', 'Add your resume', { href: '/resume' }));
    return;
  }
  showCheck(check);
  byId('check-ats').hidden = false;
  byId<HTMLButtonElement>('check-ats-generated').addEventListener('click', (event) => void readAts(event.currentTarget as HTMLButtonElement));
  const files = (await api<{ data: CvFile[] }>('/api/v1/profile/cv').catch(() => ({ data: [] as CvFile[] }))).data;
  for (const file of files) {
    const button = el('button', `Check ${file.originalName}`, { type: 'button', class: 'secondary' });
    button.addEventListener('click', () => void readAts(button, file.id));
    byId('check-ats-buttons').append(' ', button);
  }
});
