import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { toDocx, toPdf } from '../packages/documents/src/document-export.ts';

const cv = 'Tailored CV highlights — Engineer at A&B <Ltd>\n\nRelevant to this role:\n• skills: React (TypeScript) \\ Node\n' + 'word '.repeat(60);

test('docx is a well-formed zip whose document holds every line as escaped text', () => {
  const file = toDocx(cv);
  const entries = new Map<string, string>();
  for (let at = 0; file.readUInt32LE(at) === 0x04034b50;) {
    const size = file.readUInt32LE(at + 18); const nameLength = file.readUInt16LE(at + 26);
    const name = file.subarray(at + 30, at + 30 + nameLength).toString(); const data = file.subarray(at + 30 + nameLength, at + 30 + nameLength + size);
    assert.equal(crc32(data), file.readUInt32LE(at + 14), `${name} crc`);
    entries.set(name, data.toString()); at += 30 + nameLength + size;
  }
  assert.deepEqual([...entries.keys()], ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']);
  const doc = entries.get('word/document.xml')!;
  assert.match(doc, /Engineer at A&amp;B &lt;Ltd&gt;/);
  assert.match(doc, /• skills: React \(TypeScript\)/);
  assert.equal(file.readUInt32LE(file.length - 22), 0x06054b50);
});

test('pdf has a valid xref, standard font and escaped, wrapped text', () => {
  const file = toPdf(cv); const raw = file.toString('latin1');
  assert.ok(raw.startsWith('%PDF-1.4'));
  assert.match(raw, /\/BaseFont \/Helvetica \/Encoding \/WinAnsiEncoding/);
  const startxref = Number(raw.match(/startxref\n(\d+)/)![1]);
  assert.ok(raw.startsWith('xref', startxref));
  const offsets = [...raw.slice(startxref).matchAll(/(\d{10}) 00000 n/g)].map((m) => Number(m[1]));
  offsets.forEach((offset, index) => assert.ok(raw.startsWith(`${index + 1} 0 obj`, offset), `object ${index + 1} offset`));
  assert.match(raw, /\(\x95 skills: React \\\(TypeScript\\\) \\\\ Node\) '/);
  assert.match(raw, /Engineer at A&B <Ltd>/);
  assert.ok(raw.split('\n').filter((line) => line.startsWith('(word')).length >= 2, 'long lines wrap');
});

test('pdf paginates long drafts', () => {
  const raw = toPdf(Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n')).toString('latin1');
  assert.match(raw, /\/Count 3 /);
});
