/**
 * Autopilot submit for the Stagehand session. Kept out of stagehand-session.ts so the rehearsal adapter
 * itself contains no click, and only attached when the operator enabled JOBPILOT_AUTOPILOT_SUBMIT.
 */
import { classifySubmission, type SubmitEvidence } from './prefill-rehearsal.ts';

/** Thrown before any click: nothing was sent, so the run is reported as not submitted rather than unknown. */
export class SubmitNotAttemptedError extends Error {
  constructor(message: string) { super(message); this.name = 'SubmitNotAttemptedError'; }
}

// Tags exactly one visible submit control inside the form that holds the filled fields.
const TAG_SUBMIT_SCRIPT = `(() => {
  const field = document.querySelector('[data-jobpilot-ref]');
  const scope = (field && field.closest('form')) || document;
  const visible = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && !element.disabled; };
  const text = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').trim();
  let candidates = [...scope.querySelectorAll('button[type=submit], input[type=submit], button:not([type])')].filter(visible).filter((element) => /submit|apply/i.test(text(element)));
  if (candidates.length > 1) candidates = candidates.filter((element) => /submit (my |your )?application/i.test(text(element)));
  if (candidates.length !== 1) return candidates.length;
  candidates[0].setAttribute('data-jobpilot-submit', '1');
  return 1;
})()`;
const PAGE_TEXT_SCRIPT = `(() => (document.body ? document.body.innerText : '').slice(0, 20000))()`;

interface PageLike {
  evaluate<R = unknown>(expression: string): Promise<R>;
  locator(selector: string): { click(): Promise<void> };
  url(): Promise<string>;
}

export async function submitForm(page: PageLike, options: { timeoutMs?: number; pollMs?: number } = {}): Promise<SubmitEvidence> {
  const found = await page.evaluate<number>(TAG_SUBMIT_SCRIPT);
  if (found !== 1) throw new SubmitNotAttemptedError(found ? 'More than one submit button; submit it yourself.' : 'No submit button was found.');
  const formUrl = await page.url();
  await page.locator('[data-jobpilot-submit="1"]').click();
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let evidence: SubmitEvidence = { finalUrl: formUrl, pageText: '' };
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 500));
    // The page may be mid-navigation; a failed read just means "try again".
    try { evidence = { finalUrl: await page.url(), pageText: await page.evaluate<string>(PAGE_TEXT_SCRIPT) }; } catch { continue; }
    if (classifySubmission(evidence, formUrl) === 'CONFIRMED') break;
  }
  return evidence;
}
