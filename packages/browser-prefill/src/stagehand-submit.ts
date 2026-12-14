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
  // JazzHR's button is a link to nowhere.
  const PRESSABLE = 'button, input[type=submit], input[type=button], [role=button], a[href="#"], a:not([href])';
  const buttons = [...scope.querySelectorAll(PRESSABLE)].filter(visible);
  if (strict) {
    // Unknown sites: only a single-page form. A Next/Continue button or "Step 1 of 3" means the click would not send it.
    if (buttons.some((element) => /^(next|continue)\\b/i.test(text(element)))) return -1;
    if (!lastStep && /step\\s+\\d+\\s*(of|\\/)\\s*\\d+/i.test(scope.innerText || '')) return -1;
    if ([...scope.querySelectorAll('input[type=password]')].some(visible)) return -2;
  }
  // Job forms in the languages of the boards JobPilot collects from. Applying through another account is never the button.
  const SENDS = /\\b(submit|apply|send|bewerbung|absenden|abschicken|bewerben|envoyer|postuler|enviar|solicitar|postular|versturen|verzenden|solliciteren|invia|candidati)\\b/i;
  const CLEARLY_SENDS = /^((submit|send)( (my|your|the|this))?( job)?( application| form)?|apply( now| for (this|the) (job|position|role))?|(jetzt |meine |deine )?(bewerbung )?(absenden|abschicken|senden|einreichen)|jetzt bewerben|envoyer( ma| votre| la)?( candidature)?|postuler|enviar( mi| la| tu)?( solicitud| candidatura)?|(sollicitatie )?(versturen|verzenden)|invia( la)?( candidatura)?)$/i;
  const ELSEWHERE = /linkedin|indeed|google|xing|facebook|seek\\b|\\b(with|using|mit|avec|con)\\b/i;
  const sends = (element) => {
    const label = text(element).replace(/\\s+/g, ' ');
    if (NOT_SUBMIT.test(label) || ELSEWHERE.test(label)) return false;
    // Lever and Breezy send with a plain button, so its wording must leave no doubt; a real submit button may say more.
    const real = element.matches('input[type=submit], button[type=submit]') || (element.tagName === 'BUTTON' && !element.hasAttribute('type'));
    return CLEARLY_SENDS.test(label) || (real && SENDS.test(label));
  };
  let candidates = buttons.filter(sends);
  // Some forms keep their button outside the <form>.
  if (!candidates.length && !strict && scope !== document) candidates = [...document.querySelectorAll(PRESSABLE)].filter(visible).filter(sends);
  const narrow = (keep) => { const kept = candidates.filter(keep); if (candidates.length > 1 && kept.length) candidates = kept; };
  narrow((element) => element.matches('[type=submit]'));
  narrow((element) => /application|bewerbung|candidature|solicitud|candidatura|sollicitatie/i.test(text(element)));
  // Some forms keep the button off until everything required is answered (Personio).
  if (!candidates.length && [...scope.querySelectorAll('button, input[type=submit]')].some((element) => element.disabled && element.getClientRects().length && sends(element))) return -3;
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

/** Evaluation only: the text of the button a submit would press, or '' when there is not exactly one. Clicks nothing. */
export async function findSubmitButton(page: PageLike): Promise<string> {
  const found = await page.evaluate<number>(tagSubmitScript(false));
  if (found === -3) return '(off until the form is complete)';
  if (found !== 1) return '';
  return page.evaluate<string>(`(() => { const e = document.querySelector('[data-jobpilot-submit]'); return (e.innerText || e.value || e.getAttribute('aria-label') || '').trim(); })()`);
}

/**
 * Clicks the form's single submit button and watches for a confirmation for up to 20 s. `strict` (used for sites
 * without their own adapter) also refuses multi-step forms and sign-in forms before any click.
 */
export async function submitForm(page: PageLike, options: { timeoutMs?: number; pollMs?: number; strict?: boolean; reachedLastStep?: boolean } = {}): Promise<SubmitEvidence> {
  const found = await page.evaluate<number>(tagSubmitScript(Boolean(options.strict), Boolean(options.reachedLastStep)));
  if (found === -1) throw new SubmitNotAttemptedError('This form has several steps; finish it on the site yourself.');
  if (found === -2) throw new SubmitNotAttemptedError('The form asks for a password; finish it on the site yourself.');
  if (found === -3) throw new SubmitNotAttemptedError('The site keeps its Submit button switched off, so something on the form is still missing.');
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
