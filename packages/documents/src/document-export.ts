import { crc32 } from 'node:zlib';

// ATS-safe output: one column, standard font, real text (no images, tables or text boxes), one paragraph per line.

export const exportFormats = ['docx', 'pdf'] as const;
export type ExportFormat = (typeof exportFormats)[number];
export const exportContentTypes: Record<ExportFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
};

// Characters XML 1.0 forbids; a stray one would make Word refuse the file.
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const xml = (text: string) => text.replace(XML_INVALID, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function toDocx(text: string): Buffer {
  const paragraphs = text.split(/\r?\n/).map((line) => line.trim()
    ? `<w:p><w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="22"/></w:rPr><w:t xml:space="preserve">${xml(line)}</w:t></w:r></w:p>`
    : '<w:p/>').join('');
  return zip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr></w:body></w:document>`],
  ]);
}

/** Minimal ZIP (stored, no compression): enough for a DOCX package. */
function zip(files: [name: string, content: string][]): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name, 'utf8'); const data = Buffer.from(content, 'utf8'); const crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46); entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(nameBytes.length, 28); entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data); central.push(entry, nameBytes); offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

// WinAnsi codes for the non-Latin-1 characters drafts actually use; anything else outside Latin-1 becomes '?'.
const WIN_ANSI: Record<string, number> = { '•': 0x95, '—': 0x97, '–': 0x96, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '…': 0x85, '€': 0x80 };
// Spelled out: the PDF's standard font has no glyph for them.
const SPELLED: Record<string, string> = { '₦': 'NGN ', '₵': 'GHS ', '−': '-', '\u00a0': ' ' };
/** Letters with no accent to drop: Hausa hooked letters, and a few European ones. */
const PLAIN: Record<string, string> = { Ɓ: 'B', ɓ: 'b', Ɗ: 'D', ɗ: 'd', Ƙ: 'K', ƙ: 'k', Ƴ: 'Y', ƴ: 'y', Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', ı: 'i', Œ: 'OE', œ: 'oe', Ø: 'O', ø: 'o', Æ: 'AE', æ: 'ae', ß: 'ss' };
/** Letters without accents or hooks ("Adébáyọ̀" → "Adebayo", "Ɗanjuma" → "Danjuma"), for file names. */
export const plainLetters = (text: string) => [...text.normalize('NFD').replace(/\p{M}/gu, '')].map((char) => PLAIN[char] ?? char).join('');
const latin1 = (code: number) => code >= 0x20 && code <= 0xff;
/** One character as WinAnsi bytes. Outside Latin-1, a letter keeps its base letter (Yoruba "ọ" → "o", "Ṣ" → "S")
 * rather than becoming "?", so names stay readable to people and parsers. The Word file keeps every character. */
function winAnsiChar(char: string): number[] {
  if (WIN_ANSI[char] !== undefined) return [WIN_ANSI[char]!];
  if (latin1(char.charCodeAt(0))) return [char.charCodeAt(0)];
  const spelled = SPELLED[char] ?? PLAIN[char];
  if (spelled !== undefined) return [...spelled].map((c) => c.charCodeAt(0));
  const base = char.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
  if (base && base !== char && [...base].every((c) => latin1(c.charCodeAt(0)))) return [...base].map((c) => c.charCodeAt(0));
  return [0x3f];
}
// NFC first, so "é" written as e + accent stays "é"; marks left over after a base letter (Yoruba tones on "ọ̀") are dropped.
const winAnsi = (text: string) => Buffer.from([...text.normalize('NFC').replace(/(?<=\P{M})\p{M}+/gu, (marks, offset, whole) => {
  const before = [...whole.slice(0, offset)].at(-1) ?? '';
  return latin1(before.charCodeAt(0)) && (before + marks).normalize('NFC').length === 1 && latin1((before + marks).normalize('NFC').charCodeAt(0)) ? marks : '';
})].flatMap(winAnsiChar));
const pdfString = (bytes: Buffer) => Buffer.concat([Buffer.from('('), Buffer.from([...bytes].flatMap((b) => b === 0x28 || b === 0x29 || b === 0x5c ? [0x5c, b] : [b])), Buffer.from(')')]);

const PAGE = { width: 595, height: 842, margin: 56, size: 11, leading: 15 }; // A4, points
// shortcut: wraps by character count (Helvetica averages ~0.5em), not measured glyph widths; upgrade to an AFM width table if lines overflow.
const WRAP_AT = Math.floor((PAGE.width - 2 * PAGE.margin) / (PAGE.size * 0.5));

function wrap(line: string): string[] {
  if (line.length <= WRAP_AT) return [line];
  const out: string[] = []; let current = '';
  const indent = line.match(/^\s*/)![0];
  for (const word of line.trim().split(/\s+/)) {
    for (let piece = word; piece; piece = piece.slice(WRAP_AT)) {
      const chunk = piece.slice(0, WRAP_AT);
      if (current && (current + ' ' + chunk).length > WRAP_AT) { out.push(current); current = indent + chunk; }
      else current = current ? `${current} ${chunk}` : indent + chunk;
    }
  }
  if (current) out.push(current);
  return out;
}

export function toPdf(text: string): Buffer {
  const lines = text.split(/\r?\n/).flatMap(wrap);
  const perPage = Math.floor((PAGE.height - 2 * PAGE.margin) / PAGE.leading);
  const pages: string[][] = [];
  for (let i = 0; i < Math.max(lines.length, 1); i += perPage) pages.push(lines.slice(i, i + perPage));

  // Objects: 1 catalog, 2 page tree, 3 font, then a page + content stream pair per page.
  const objects: Buffer[] = [];
  const kids = pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ');
  objects.push(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'));
  objects.push(Buffer.from(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`));
  objects.push(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'));
  pages.forEach((pageLines, index) => {
    const stream = Buffer.concat([
      Buffer.from(`BT /F1 ${PAGE.size} Tf ${PAGE.leading} TL ${PAGE.margin} ${PAGE.height - PAGE.margin - PAGE.size} Td\n`),
      ...pageLines.map((line) => Buffer.concat([pdfString(winAnsi(line)), Buffer.from(" '\n")])),
      Buffer.from('ET'),
    ]);
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`));
    objects.push(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')]));
  });

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets: number[] = []; let size = parts[0].length;
  objects.forEach((body, index) => {
    const obj = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    offsets.push(size); parts.push(obj); size += obj.length;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(parts);
}
