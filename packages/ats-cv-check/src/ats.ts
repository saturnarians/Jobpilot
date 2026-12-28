/**
 * ATS reading (docs/features/cv-check.md): does a parser get your details out of the file you send? JobPilot reads the
 * file with the same rules-only reader it uses to import CVs (services/brain: pdfminer, Mammoth), then checks what it
 * read against your resume, and shows the text it read, so a scrambled layout is plain to see.
 *
 * Two files can be checked: the CV JobPilot generates and attaches (from your resume), and a CV file you uploaded.
 */
import type { CvLine, ParseReport } from '../../cv-import/src/read-cv.ts';
import type { Resume } from '../../resume/src/resume.ts';

export interface AtsItem { label: string; ok: boolean; detail?: string }
export interface AtsRead {
  source: 'GENERATED' | 'UPLOADED';
  fileName: string | null;
  /** Share of items read correctly, out of 100. */
  score: number;
  items: AtsItem[];
  /** What the parser read, line by line (first 6,000 characters). */
  text: string;
}

const flat = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
const digits = (value: string) => value.replace(/\D/g, '');

/** Compares what the parser read with the resume (the details the person entered). */
export function compareRead(reference: Resume, read: { lines: CvLine[]; resume: Resume; report: ParseReport }, source: AtsRead['source'], fileName: string | null): AtsRead {
  const text = read.lines.map((line) => line.text).join('\n');
  const haystack = flat(text);
  const has = (value: string | undefined) => !!value && haystack.includes(flat(value));
  const items: AtsItem[] = [];
  const basics = reference.basics ?? {};
  items.push({ label: 'Text can be read', ok: read.lines.length >= 5, ...(read.lines.length >= 5 ? {} : { detail: 'Almost no text: is this a scan or a picture? Export it from Word or Google Docs as a PDF.' }) });
  if (basics.name) items.push({ label: 'Name', ok: has(basics.name) && flat(read.resume.basics?.name ?? '') === flat(basics.name),
    ...(has(basics.name) && flat(read.resume.basics?.name ?? '') !== flat(basics.name) ? { detail: `Read as "${read.resume.basics?.name ?? 'nothing'}". Put your name alone on the first line.` } : {}) });
  if (basics.email) items.push({ label: 'Email', ok: has(basics.email), ...(has(basics.email) ? {} : { detail: 'Not found as text. Write it out; do not use an icon or an image.' }) });
  if (basics.phone) {
    const found = digits(text).includes(digits(basics.phone));
    items.push({ label: 'Phone', ok: found, ...(found ? {} : { detail: 'Not found as text.' }) });
  }
  for (const job of reference.work ?? []) {
    if (job.position) items.push({ label: `Title: ${job.position}`, ok: has(job.position), ...(has(job.position) ? {} : { detail: 'Not found: titles in tables, columns or text boxes are often lost.' }) });
    if (job.name) items.push({ label: `Employer: ${job.name}`, ok: has(job.name) });
    const year = /^(\d{4})/.exec(job.startDate ?? '')?.[1];
    if (year) items.push({ label: `Dates: ${job.position ?? job.name ?? 'a role'}`, ok: haystack.includes(year), ...(haystack.includes(year) ? {} : { detail: 'The start year was not found.' }) });
  }
  const skills = (reference.skills ?? []).flatMap((group) => group.keywords ?? []).filter(Boolean);
  if (skills.length) {
    const missing = skills.filter((skill) => !has(skill));
    items.push({ label: `Skills (${skills.length - missing.length} of ${skills.length})`, ok: missing.length <= skills.length * 0.2,
      ...(missing.length ? { detail: `Not found: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}` } : {}) });
  }
  for (const [section, label] of [['work', 'Experience heading'], ['education', 'Education heading'], ['skills', 'Skills heading']] as const) {
    if (!(section === 'work' ? reference.work : section === 'education' ? reference.education : reference.skills)?.length) continue;
    const seen = (read.report.sections[section] ?? 0) > 0;
    items.push({ label, ok: seen, ...(seen ? {} : { detail: `No "${section === 'work' ? 'Experience' : section === 'education' ? 'Education' : 'Skills'}" heading was recognised: use a plain one.` }) });
  }
  const unplaced = read.lines.length ? read.report.unplaced / read.lines.length : 0;
  items.push({ label: 'Simple layout', ok: unplaced <= 0.3,
    ...(unplaced <= 0.3 ? {} : { detail: `${Math.round(unplaced * 100)}% of lines could not be placed in a section: columns, tables and icons confuse parsers.` }) });
  const ok = items.filter((item) => item.ok).length;
  return { source, fileName, score: Math.round(ok / items.length * 100), items, text: text.slice(0, 6_000) };
}
