/**
 * A deliberately small Markdown renderer for the legal pages (packages/legal/content/*.md), so the text can be
 * edited, or reviewed by a lawyer, without touching code. Supports: # ## ### headings, paragraphs, "- " lists,
 * **bold**, _italic_ and [links](https://… | mailto:… | /path | #anchor). Everything else is escaped text:
 * raw HTML in the source is shown, never executed.
 */
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const slug = (text: string) => text.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function inline(text: string): string {
  let html = escape(text);
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[\s(])_(.+?)_(?=[\s.,;:)]|$)/g, '$1<em>$2</em>');
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label: string, href: string) => {
    const target = href.replace(/&amp;/g, '&');
    if (!/^(https:\/\/|mailto:|\/|#)/.test(target)) return match; // no javascript:, data:, relative tricks
    const external = target.startsWith('https://');
    return `<a href="${escape(target)}"${external ? ' rel="noopener noreferrer"' : ''}>${label}</a>`;
  });
  return html;
}

export function renderMarkdown(source: string): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (paragraph.length) out.push(`<p>${inline(paragraph.join(' '))}</p>`);
    if (list.length) out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`);
    paragraph = []; list = [];
  };
  for (const raw of source.split('\n')) {
    const line = raw.trimEnd();
    const heading = line.match(/^(#{1,3}) (.+)$/);
    if (heading) {
      flush();
      const level = heading[1].length;
      const text = inline(heading[2]);
      out.push(`<h${level}${level > 1 ? ` id="${slug(text)}"` : ''}>${text}</h${level}>`);
    } else if (/^- /.test(line)) {
      if (paragraph.length) { out.push(`<p>${inline(paragraph.join(' '))}</p>`); paragraph = []; }
      list.push(line.slice(2));
    } else if (/^ {2,}\S/.test(line) && list.length) {
      list[list.length - 1] += ` ${line.trim()}`; // wrapped list item
    } else if (!line.trim()) {
      flush();
    } else {
      if (list.length) { out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`); list = []; }
      paragraph.push(line.trim());
    }
  }
  flush();
  return out.join('\n');
}
