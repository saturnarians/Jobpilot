/**
 * Text lines from a CV file, keeping the reading order of the layout (docs/features/cv-import.md).
 * Runs inside extract-worker.ts (a worker thread with memory and time limits), never on the API's main thread.
 *
 * PDF: pdf.js (through unpdf, MIT; pdf.js is Apache-2.0) gives each text run with its position. Runs on the same
 * baseline become one line; a wide gap inside a line becomes three spaces, which the parser treats as a separator
 * ("Software Engineer | Paystack        Jan 2022 – Present"). Two-column layouts are read column by column, with any
 * full-width header first, so a sidebar's skills do not interleave with the main column's experience.
 *
 * DOCX: Mammoth (BSD-2) parses the document; its tree (not HTML) gives paragraphs, list items, headings and table rows
 * as lines. Images are dropped.
 */
import type { CvLine } from './parse-cv.ts';

export const MAX_PAGES = 6;
const MAX_LINES = 2_000;

export interface TextRun { text: string; x: number; y: number; width: number; size: number }

/** Reading-order lines for one page. Exported for tests: the layout rules are the part most worth pinning down. */
export function layoutPage(runs: TextRun[], pageWidth: number): CvLine[] {
  const items = runs.filter((run) => run.text.trim() && Number.isFinite(run.x) && Number.isFinite(run.y));
  if (!items.length) return [];
  const split = columnSplit(items, pageWidth);
  if (!split) return group(items);
  return [...group(split.header), ...group(split.left), ...group(split.right)];
}

/** A vertical gutter between 25% and 75% of the width that no body text crosses; text crossing it may only sit above. */
function columnSplit(items: TextRun[], pageWidth: number): { header: TextRun[]; left: TextRun[]; right: TextRun[] } | null {
  let best: { header: TextRun[]; left: TextRun[]; right: TextRun[]; balance: number } | null = null;
  for (let s = pageWidth * 0.25; s <= pageWidth * 0.75; s += 2) {
    const left = items.filter((item) => item.x + item.width <= s - 6);
    const right = items.filter((item) => item.x >= s + 6);
    if (left.length < 5 || right.length < 5) continue;
    const others = items.filter((item) => !left.includes(item) && !right.includes(item));
    const top = Math.min(Math.max(...left.map((item) => item.y)), Math.max(...right.map((item) => item.y)));
    // Anything crossing the gutter must be above both columns (a full-width name and contact header), and the
    // columns must really run side by side (both have text in the same vertical band).
    if (others.some((item) => item.y <= top + 1)) continue;
    const bottom = Math.max(Math.min(...left.map((item) => item.y)), Math.min(...right.map((item) => item.y)));
    const beside = (side: TextRun[]) => new Set(side.filter((item) => item.y <= top + 1 && item.y >= bottom - 1).map((item) => Math.round(item.y))).size;
    if (beside(left) < 3 || beside(right) < 3) continue;
    const header = [...others, ...left.filter((item) => item.y > top + 1), ...right.filter((item) => item.y > top + 1)];
    const balance = Math.min(left.length, right.length);
    if (!best || balance > best.balance) {
      best = { header, left: left.filter((item) => !header.includes(item)), right: right.filter((item) => !header.includes(item)), balance };
    }
  }
  return best;
}

/** Runs on the same baseline → one line, left to right, with spacing from the gaps. */
function group(items: TextRun[]): CvLine[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: TextRun[][] = [];
  for (const item of sorted) {
    const line = lines[lines.length - 1];
    const tolerance = Math.max(2, (line?.[0]?.size ?? item.size) * 0.45);
    if (line && Math.abs(line[0]!.y - item.y) <= tolerance) line.push(item); else lines.push([item]);
  }
  return lines.map((line) => {
    const ordered = line.sort((a, b) => a.x - b.x);
    const size = Math.max(...ordered.map((item) => item.size));
    let text = '';
    let end = -Infinity;
    for (const item of ordered) {
      const gap = item.x - end;
      if (text) text += gap > size * 1.8 ? '   ' : gap > size * 0.12 && !text.endsWith(' ') && !item.text.startsWith(' ') ? ' ' : '';
      text += item.text;
      end = item.x + item.width;
    }
    return { text: text.replace(/[ \t]+$/, ''), size: Math.round(size * 10) / 10 };
  }).filter((line) => line.text.trim());
}

/** Lines of a PDF, page by page. */
export async function pdfLines(bytes: Uint8Array): Promise<CvLine[]> {
  const { getDocumentProxy } = await import('unpdf');
  // unpdf's serverless pdf.js build has no eval path at all (no font code compiled from the file: the CVE-2024-4367
  // class of bug), and fonts are never loaded: only text positions are needed. verbosity 0 keeps its warnings quiet.
  const document = await getDocumentProxy(bytes, { disableFontFace: true, useSystemFonts: false, stopAtErrors: false, verbosity: 0 });
  try {
    const lines: CvLine[] = [];
    for (let number = 1; number <= Math.min(document.numPages, MAX_PAGES) && lines.length < MAX_LINES; number++) {
      const page = await document.getPage(number);
      const [x0, , x1] = page.view as [number, number, number, number];
      const content = await page.getTextContent();
      const runs: TextRun[] = [];
      for (const item of content.items as Array<{ str?: string; transform?: number[]; width?: number; height?: number }>) {
        if (typeof item.str !== 'string' || !item.transform) continue;
        const [a = 0, b = 0, , , x = 0, y = 0] = item.transform;
        runs.push({ text: item.str, x, y, width: item.width ?? 0, size: Math.hypot(a, b) || item.height || 0 });
      }
      lines.push(...layoutPage(runs, x1 - x0));
      page.cleanup();
    }
    return lines.slice(0, MAX_LINES);
  } finally {
    // The worker thread ends right after, which frees everything; this only drops page caches sooner.
    await document.cleanup().catch(() => undefined);
  }
}

interface DocxNode {
  type: string; value?: string; children?: DocxNode[]; styleName?: string | null; numbering?: unknown;
  fontSize?: number | null; isAllCaps?: boolean;
}

/**
 * Lines of a DOCX, read from Mammoth's document tree (never from HTML, so there is no markup to strip or entities to
 * decode). List items get a bullet, headings a larger size, Word's "All caps" formatting is applied, and table rows
 * become one line with wide gaps between cells.
 */
export async function docxLines(bytes: Uint8Array): Promise<CvLine[]> {
  const mammoth = (await import('mammoth')).default;
  let root: DocxNode | null = null;
  await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, {
    convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
    transformDocument: (document: DocxNode) => { root = document; return document; },
  });
  const lines: CvLine[] = [];
  const textOf = (node: DocxNode, caps = false): { text: string; size: number } => {
    if (node.type === 'text') return { text: caps ? (node.value ?? '').toUpperCase() : node.value ?? '', size: 0 };
    if (node.type === 'tab') return { text: '   ', size: 0 };
    if (node.type === 'break') return { text: '\n', size: 0 };
    let text = '';
    let size = node.fontSize ?? 0;
    for (const child of node.children ?? []) {
      const part = textOf(child, caps || node.isAllCaps === true);
      text += part.text;
      size = Math.max(size, part.size);
    }
    return { text, size };
  };
  const push = (text: string, size: number) => {
    for (const piece of text.split('\n')) {
      const clean = piece.replace(/\u00a0/g, ' ').replace(/[ \t]+$/, '').trim();
      if (clean && lines.length < MAX_LINES) lines.push({ text: clean, size });
    }
  };
  const walk = (node: DocxNode) => {
    if (lines.length >= MAX_LINES) return;
    if (node.type === 'paragraph') {
      const { text, size } = textOf(node);
      const heading = /^(?:heading\s*(\d)|title)$/i.exec(node.styleName ?? '');
      const headingSize = heading ? (heading[1] ? Math.max(12, 22 - Number(heading[1]) * 2) : 22) : 0;
      push(node.numbering ? `• ${text.trim()}` : text, Math.max(size || 11, headingSize));
      return;
    }
    if (node.type === 'tableRow') {
      const cells = (node.children ?? []).map((cell) => (cell.children ?? []).map((child) => textOf(child).text.trim()).filter(Boolean).join(' ')).filter(Boolean);
      push(cells.join('   '), 11);
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  if (root) walk(root);
  return lines;
}
