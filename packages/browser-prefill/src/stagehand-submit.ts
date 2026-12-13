/**
 * Autopilot submit for the Stagehand session. Kept out of stagehand-session.ts so the rehearsal adapter
 * itself contains no click, and only attached when the operator enabled JOBPILOT_AUTOPILOT_SUBMIT.
 */
import { classifySubmission, type SubmitEvidence } from './prefill-rehearsal.ts';

/** Thrown before any click: nothing was sent, so the run is reported as not submitted rather than unknown. */
export class SubmitNotAttemptedError extends Error {
  constructor(message: string) { super(message); this.name = 'SubmitNotAttemptedError'; }
}

// Tags exactly one visible submit control inside the form that holds the filled fields. Returns 1 when tagged, the number
// of candidates otherwise (0 or more than 1), -1 for a multi-step form and -2 for a sign-in form (strict mode only).
const tagSubmitScript = (strict: boolean, reachedLastStep = false) => `(() => {
  const strict = ${strict ? 'true' : 'false'};
  for (const old of document.querySelectorAll('[data-jobpilot-submit]')) old.removeAttribute('data-jobpilot-submit');
  // JobPilot walked the earlier steps itself (stagehand-navigate.ts), so "Step 3 of 3" on the last page is expected.
  const lastStep = ${reachedLastStep ? 'true' : 'false'};
  const field = document.querySelector('[data-jobpilot-ref]');
  const scope = (field && field.closest('form')) || document;
  const visible = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && !element.disabled; };
  const text = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').trim();
  const NOT_SUBMIT = /^(next|continue|save|search|back|previous|sign ?in|log ?in|register|create account)\\b/i;
  const buttons = [...scope.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')].filter(visible);
  if (strict) {
    // Unknown sites: only a single-page form. A Next/Continue button or "Step 1 of 3" means the click would not send it.
    if (buttons.some((element) => /^(next|continue)\\b/i.test(text(element)))) return -1;
    if (!lastStep && /step\\s+\\d+\\s*(of|\\/)\\s*\\d+/i.test(scope.innerText || '')) return -1;
    if ([...scope.querySelectorAll('input[type=password]')].some(visible)) return -2;
  }
  let candidates = [...scope.querySelectorAll('button[type=submit], input[type=submit], button:not([type])')].filter(visible)
    .filter((element) => (strict ? /submit|apply|send/i : /submit|apply/i).test(text(element)) && !NOT_SUBMIT.test(text(element)));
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

/**
 * Clicks the form's single submit button and watches for a confirmation for up to 20 s. `strict` (used for sites
 * without their own adapter) also refuses multi-step forms and sign-in forms before any click.
 */
export async function submitForm(page: PageLike, options: { timeoutMs?: number; pollMs?: number; strict?: boolean; reachedLastStep?: boolean } = {}): Promise<SubmitEvidence> {
  const found = await page.evaluate<number>(tagSubmitScript(Boolean(options.strict), Boolean(options.reachedLastStep)));
  if (found === -1) throw new SubmitNotAttemptedError('This form has several steps; finish it on the site yourself.');
  if (found === -2) throw new SubmitNotAttemptedError('The form asks for a password; finish it on the site yourself.');
  if (found !== 1) throw new SubmitNotAttemptedError(found ? 'More than one submit button; submit it yourself.' : 'No submit button was found.');
  const formUrl = await page.url();
  // Wording already on the page (e.g. "Thank you for your interest") must not count as a confirmation afterwards.
  const pageTextBefore = await page.evaluate<string>(PAGE_TEXT_SCRIPT).catch(() => '');
  // Navigation installs a guard that cancels native form submission (stagehand-navigate.ts); this is the approved click.
  await page.evaluate('(() => { window.__jobpilotAllowSubmit = true; if (window.__jobpilotNet) window.__jobpilotNet.hold = false; return true; })()');
  await page.locator('[data-jobpilot-submit="1"]').click();
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  let evidence: SubmitEvidence = { finalUrl: formUrl, pageText: '', pageTextBefore };
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 500));
    // The page may be mid-navigation; a failed read just means "try again".
    try { evidence = { finalUrl: await page.url(), pageText: await page.evaluate<string>(PAGE_TEXT_SCRIPT), pageTextBefore }; } catch { continue; }
    if (classifySubmission(evidence, formUrl) === 'CONFIRMED') break;
  }
  return evidence;
}
