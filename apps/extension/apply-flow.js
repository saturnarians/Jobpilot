// Pure helpers for the one-click apply flow in popup.js (no chrome.* or DOM), so they can be tested in Node.

/** Lever and Ashby keep the form on its own page next to the posting; Greenhouse and Workday show it in place. */
export function applicationFormUrl(url) {
  const page = new URL(url);
  if (page.protocol !== 'https:') return null;
  const parts = page.pathname.split('/').filter(Boolean);
  if (page.hostname === 'jobs.lever.co' && parts.length === 2) return `${page.origin}/${parts.join('/')}/apply`;
  if (page.hostname === 'jobs.ashbyhq.com' && parts.length === 2) return `${page.origin}/${parts.join('/')}/application`;
  return null;
}

/** A page "has the form" when some frame shows at least two empty fields; one stray box is a search bar, not a form. */
export function hasForm(probes) {
  return probes.some((frame) => (frame.emptyFields || 0) >= 2);
}

/** The server trims and collapses whitespace in questions; compare the same way. */
export function sameQuestion(a, b) {
  const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  return norm(a) === norm(b);
}
