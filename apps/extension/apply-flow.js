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

/** At most this many pages per "Fill and continue" click. */
export const MAX_PAGES = 10;

/** True when the server sent the user's own saved equal-opportunity answers (sensitive-answers setting on). */
export function hasEeoAnswers(fields) {
  return (fields || []).some((field) => ['gender', 'ethnicity', 'veteran', 'disability'].includes(String(field.key || '').toLowerCase()) && String(field.value || '').trim());
}

/**
 * What "Fill and continue" does on this page, from every frame's jobpilotSteps() (each with its frameId).
 * - stop: something needs the user (a check, a sign-in, an empty required field, AI drafts to read, unclear buttons);
 * - next: press the one clear Next button;
 * - review: the page shows exactly one Submit button; the panel shows the review and waits for the user's tap.
 * `page` counts pages already moved past in this run; `draftedNow` is how many AI drafts this run just typed here.
 */
export function decideStep(frames, page, draftedNow = 0) {
  const guard = frames.map((frame) => frame.guard).find(Boolean);
  if (guard) return { action: 'stop', reason: guard };
  const left = frames.flatMap((frame) => frame.requiredLeft || []);
  if (left.length) return { action: 'stop', reason: 'REQUIRED', left };
  if (draftedNow) return { action: 'stop', reason: 'DRAFTS' };
  const withButtons = frames.filter((frame) => frame.next?.length || frame.submit?.length || frame.unknownSubmit);
  if (!withButtons.length) return { action: 'stop', reason: 'NO_BUTTON' };
  if (withButtons.length > 1) return { action: 'stop', reason: 'SEVERAL_FORMS' };
  const [frame] = withButtons;
  if (frame.submit.length || frame.unknownSubmit) {
    return frame.submit.length === 1 && !frame.unknownSubmit
      ? { action: 'review', label: frame.submit[0], frameId: frame.frameId, url: frame.url }
      : { action: 'stop', reason: 'SUBMIT_UNCLEAR' };
  }
  if (page >= MAX_PAGES) return { action: 'stop', reason: 'TOO_MANY_PAGES' };
  return frame.next.length === 1 ? { action: 'next', label: frame.next[0], frameId: frame.frameId } : { action: 'stop', reason: 'NEXT_UNCLEAR' };
}
