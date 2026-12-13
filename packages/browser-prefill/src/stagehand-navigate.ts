/**
 * Page navigation for the Stagehand session (docs/features/remote-apply.md §Smart navigation): from a job posting to its
 * application form, and from one step of a multi-page form to the next. Kept out of stagehand-session.ts, which has no
 * click at all, so that every click JobPilot makes lives in this file, stagehand-options.ts (typeahead options) or
 * stagehand-submit.ts.
 *
 * Neither operation may send an application:
 * - An Apply *link* is followed by loading its address (no click). An Apply *button* is clicked only when it is not a
 *   submit button of a form.
 * - Next/Continue is clicked only when exactly one such button is in the form, and its text says nothing about
 *   submitting. Before any click a guard cancels native form submission (the `submit` event and form.submit()), so a
 *   server-rendered "Continue" that would POST the form does nothing and the run stops there instead.
 * - A JavaScript form could send the application from its own Next handler. While a click is being followed, everything
 *   the page tries to send (fetch, XMLHttpRequest, beacons, WebSocket) is refused; see NETWORK_HOLD_SCRIPT. If it
 *   tried, the walk stops and the user finishes the form. Without that script on the page, nothing is clicked.
 * - As a last check, a confirmation that appears after a click is reported as "Submission not yet confirmed" (never
 *   "nothing was submitted") and is never retried.
 */
import { classifySubmission } from './prefill-rehearsal.ts';

interface PageLike {
  evaluate<R = unknown>(expression: string): Promise<R>;
  locator(selector: string): { click(): Promise<void> };
  goto(url: string, options?: unknown): Promise<unknown>;
  url(): Promise<string>;
}

/** Cancels native form submission on this document until stagehand-submit.ts lifts it for the approved click. */
export const SUBMIT_GUARD_SCRIPT = `(() => {
  if (window.__jobpilotGuard) return true;
  window.__jobpilotGuard = true; window.__jobpilotBlocked = 0;
  document.addEventListener('submit', (event) => { if (window.__jobpilotAllowSubmit) return; event.preventDefault(); window.__jobpilotBlocked += 1; }, true);
  const native = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () { if (window.__jobpilotAllowSubmit) return native.call(this); window.__jobpilotBlocked += 1; };
  return true;
})()`;

/**
 * Installed before any page script runs (stagehand-session.ts), so the page cannot keep an unguarded copy of these
 * functions. Does nothing until a navigation click turns `hold` on. Beacons are dropped without stopping the walk:
 * they carry analytics, and their sender never learns the outcome.
 */
export const NETWORK_HOLD_SCRIPT = `(() => {
  if (window.__jobpilotNet) return;
  const net = window.__jobpilotNet = { hold: false, held: 0 };
  const held = (method) => { if (!net.hold || /^(get|head|options)$/i.test(method || 'GET')) return false; net.held += 1; return true; };
  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    const method = (init && init.method) || (input instanceof Request ? input.method : 'GET');
    return held(method) ? Promise.reject(new TypeError('Failed to fetch')) : nativeFetch.apply(this, arguments);
  };
  const xhr = XMLHttpRequest.prototype; const open = xhr.open; const send = xhr.send; const methods = new WeakMap();
  xhr.open = function (method) { methods.set(this, String(method)); return open.apply(this, arguments); };
  xhr.send = function () {
    if (!held(methods.get(this))) return send.apply(this, arguments);
    setTimeout(() => { this.dispatchEvent(new ProgressEvent('error')); this.dispatchEvent(new ProgressEvent('loadend')); });
  };
  const beacon = navigator.sendBeacon;
  navigator.sendBeacon = function () { return net.hold ? true : beacon.apply(navigator, arguments); };
  const socketSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function () { if (!held('SEND')) return socketSend.apply(this, arguments); };
})()`;
const HOLD_SCRIPT = `(() => { if (!window.__jobpilotNet) return false; window.__jobpilotNet.hold = true; return true; })()`;
// Once the page tried to send something the hold stays on, so a retry cannot get through later.
const RELEASE_SCRIPT = `(() => { const net = window.__jobpilotNet; if (!net) return 0; if (!net.held) net.hold = false; return net.held; })()`;

const SHARED = `
  const visible = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && !element.disabled; };
  const text = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  const SENDS = /submit|send|finish|complete|confirm|apply now and|review and/i;
  // A button tagged on an earlier step (now hidden) must not be the one clicked.
  for (const old of document.querySelectorAll('[data-jobpilot-nav]')) old.removeAttribute('data-jobpilot-nav');`;

// A posting page's way into its form. Links win (followed without a click); a lone non-submit button is tagged.
const APPLY_ENTRY_SCRIPT = `(() => {${SHARED}
  const ENTRY = /^(apply|apply now|apply here|apply online|apply for (this|the) (job|position|role|vacancy)|i'?m interested|start (my |your |the )?application|begin (your )?application)$/i;
  const found = [...document.querySelectorAll('a[href], button, [role=button], input[type=button]')].filter(visible).filter((element) => ENTRY.test(text(element)));
  const here = location.href.split('#')[0];
  const hrefs = [...new Set(found.filter((element) => element.tagName === 'A').map((element) => element.href)
    .filter((href) => /^https?:/i.test(href) && href.split('#')[0] !== here))];
  if (hrefs.length === 1) return { kind: 'link', href: hrefs[0] };
  if (hrefs.length > 1) return { kind: 'none', reason: 'several apply links' };
  const buttons = found.filter((element) => element.tagName !== 'A' && !(element.type === 'submit' || (element.tagName === 'BUTTON' && !element.getAttribute('type') && element.form)));
  if (buttons.length !== 1) return { kind: 'none', reason: buttons.length ? 'several apply buttons' : 'no apply button' };
  buttons[0].setAttribute('data-jobpilot-nav', 'apply');
  return { kind: 'button' };
})()`;

// The single Next/Continue button of the form holding the filled fields.
const NEXT_SCRIPT = `(() => {${SHARED}
  const field = document.querySelector('[data-jobpilot-ref]');
  const scope = (field && (field.closest('form') || field.closest('[role=form], main, [class*=form]'))) || document;
  const NEXT = /^(next|continue|next step|next page|proceed|save (and|&) continue|continue to (the )?next (step|page))\\b/i;
  const buttons = [...scope.querySelectorAll('button, [role=button], input[type=button], input[type=submit]')].filter(visible)
    .filter((element) => NEXT.test(text(element)) && !SENDS.test(text(element)));
  if (buttons.length !== 1) return buttons.length;
  buttons[0].setAttribute('data-jobpilot-nav', 'next');
  return 1;
})()`;

const SIGNATURE_SCRIPT = `(() => [...document.querySelectorAll('input:not([type=hidden]):not([readonly]), textarea, select')]
  .filter((element) => element.getClientRects().length).map((element) => element.name + '|' + element.id + '|' + element.type).join(','))()`;
const PAGE_TEXT_SCRIPT = `(() => (document.body ? document.body.innerText : '').slice(0, 20000))()`;
const BLOCKED_SCRIPT = `(() => window.__jobpilotBlocked || 0)()`;
const READY_SCRIPT = `(() => [...document.querySelectorAll('input:not([type=hidden]):not([readonly]), textarea, select')].some((element) => element.getClientRects().length))()`;

export interface NavigationResult {
  /** The page now shows a different set of form controls (or, for open, a form at all). */
  moved: boolean;
  /** A native submission was attempted by the page and cancelled: the form continues on a server-rendered page. */
  blockedSubmit: boolean;
  /** The page's own code tried to send something after the click; it was refused and the walk must stop. */
  heldRequest: boolean;
  /** A confirmation appeared after the click: the site may have sent the application. Never retried. */
  confirmationAppeared: boolean;
  reason?: string;
}

const stayed = (reason: string): NavigationResult => ({ moved: false, blockedSubmit: false, heldRequest: false, confirmationAppeared: false, reason });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function afterClick(page: PageLike, before: { signature: string; text: string; url: string }, waitMs: number): Promise<NavigationResult> {
  const deadline = Date.now() + waitMs;
  let signature = before.signature;
  while (Date.now() < deadline) {
    await wait(300);
    try {
      const last = signature;
      signature = await page.evaluate<string>(SIGNATURE_SCRIPT);
      // Twice the same: a form that slides in (BambooHR) shows its first control well before the rest.
      if (signature && signature !== before.signature && signature === last && await page.evaluate<boolean>(READY_SCRIPT)) break;
    } catch { /* mid-navigation */ }
  }
  const text = await page.evaluate<string>(PAGE_TEXT_SCRIPT).catch(() => '');
  const url = await page.url().catch(() => before.url);
  const confirmationAppeared = classifySubmission({ finalUrl: url, pageText: text, pageTextBefore: before.text }, before.url) === 'CONFIRMED';
  const blockedSubmit = Number(await page.evaluate<number>(BLOCKED_SCRIPT).catch(() => 0)) > 0;
  const heldRequest = Number(await page.evaluate<number>(RELEASE_SCRIPT).catch(() => 0)) > 0;
  return { moved: Boolean(signature) && signature !== before.signature, blockedSubmit, heldRequest, confirmationAppeared };
}

async function snapshot(page: PageLike) {
  return { signature: await page.evaluate<string>(SIGNATURE_SCRIPT).catch(() => ''), text: await page.evaluate<string>(PAGE_TEXT_SCRIPT).catch(() => ''), url: await page.url() };
}

/** From a posting page to its form: follows the single Apply link, or clicks the single non-submit Apply button. */
export async function openApplication(page: PageLike, options: { waitMs?: number; timeoutMs?: number } = {}): Promise<NavigationResult> {
  const entry = await page.evaluate<{ kind: 'link'; href: string } | { kind: 'button' } | { kind: 'none'; reason: string }>(APPLY_ENTRY_SCRIPT);
  if (entry.kind === 'none') return stayed(entry.reason);
  const before = await snapshot(page);
  if (entry.kind === 'link') {
    await page.goto(entry.href, { timeout: options.timeoutMs ?? 30_000 } as never);
  } else {
    await page.evaluate(SUBMIT_GUARD_SCRIPT);
    if (!await page.evaluate<boolean>(HOLD_SCRIPT)) return stayed('sending could not be blocked');
    await page.locator('[data-jobpilot-nav="apply"]').click();
  }
  return afterClick(page, before, options.waitMs ?? 15_000);
}

/** One step forward in a multi-page form. Only when there is exactly one Next/Continue button that does not submit. */
export async function nextStep(page: PageLike, options: { waitMs?: number } = {}): Promise<NavigationResult> {
  const found = await page.evaluate<number>(NEXT_SCRIPT);
  if (found !== 1) return stayed(found ? 'several next buttons' : 'no next button');
  await page.evaluate(SUBMIT_GUARD_SCRIPT);
  const before = await snapshot(page);
  if (!await page.evaluate<boolean>(HOLD_SCRIPT)) return stayed('sending could not be blocked');
  await page.locator('[data-jobpilot-nav="next"]').click();
  return afterClick(page, before, options.waitMs ?? 10_000);
}
