/** /privacy and /terms (docs/operations/legal.md). The route renders the content (packages/legal); this lays it out. */
import { page } from './layout.ts';

export function renderLegalPage(name: 'privacy' | 'terms', legal: { title: string; html: string }): { html: string; nonce: string } {
  const other = name === 'privacy' ? '<a href="/terms">Terms of use</a>' : '<a href="/privacy">Privacy policy</a>';
  return page(`<div class="eyebrow">JobPilot</div><article class="legal">${legal.html}</article>
<p class="muted">See also: ${other}. Questions: use the contact address above.</p>`, '', legal.title);
}
