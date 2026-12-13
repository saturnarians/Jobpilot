/**
 * BrowserSession adapter built on Stagehand (MIT, @browserbasehq/stagehand v4).
 *
 * The deterministic path uses only Stagehand's local Chrome driver (CDP): it lists fields with one
 * in-page script, fills by selector and reads values back. No model is called unless an AI model is
 * configured, and even then the model only receives field descriptions and fact keys, never values,
 * because observe() returns selectors and the values are written locally.
 *
 * Stagehand is loaded lazily so the API and test suite do not need Chrome unless a rehearsal runs.
 */
import { basename } from 'node:path';
import type { FormField } from './field-plan.ts';
import type { BrowserSession, ChallengeState } from './prefill-rehearsal.ts';
import { submitForm } from './stagehand-submit.ts';
import { chooseOption, showsOption } from './stagehand-options.ts';

export interface StagehandSessionOptions {
  /** Chrome/Chromium binary. On Fedora: /usr/bin/chromium-browser (dnf install chromium) or /usr/bin/google-chrome. */
  executablePath?: string;
  headless?: boolean;
  /** Optional model for the AI field locator, e.g. "google/<model-name>". Omit to stay deterministic. */
  aiModel?: { modelName: string; apiKey: string } | null;
  navigationTimeoutMs?: number;
  /** Disable Chrome's sandbox. Only for CI containers that cannot provide it; keep the sandbox on elsewhere. */
  disableSandbox?: boolean;
  /** Attach the autopilot submit operation. Only true when JOBPILOT_AUTOPILOT_SUBMIT is on. */
  allowSubmit?: boolean;
  /** How long open() waits for a JavaScript-built form to appear. Default 15 s. */
  formWaitMs?: number;
}

export function stagehandOptionsFromEnv(env: Record<string, string | undefined> = process.env): StagehandSessionOptions {
  const modelName = env.JOBPILOT_PREFILL_AI_MODEL;
  const apiKey = env.JOBPILOT_PREFILL_AI_API_KEY;
  return {
    executablePath: env.JOBPILOT_CHROME_PATH || undefined,
    headless: env.JOBPILOT_PREFILL_HEADFUL !== 'true',
    aiModel: modelName && apiKey ? { modelName, apiKey } : null,
    disableSandbox: env.JOBPILOT_CHROME_DISABLE_SANDBOX === 'true',
    allowSubmit: env.JOBPILOT_AUTOPILOT_SUBMIT === 'true',
  };
}

// Runs inside the page. Tags each usable control with data-jobpilot-ref and reports its label the
// same way the extension's jobpilotLabelOf() does. Returns plain data only.
const LIST_FIELDS_SCRIPT = `(() => {
  const kinds = { text: 'text', email: 'email', tel: 'tel', url: 'url', number: 'number', search: 'text', file: 'file', checkbox: 'checkbox', radio: 'radio', password: 'password' };
  const skip = ['hidden', 'submit', 'button', 'reset', 'image'];
  const labelOf = (element) => {
    const parts = [];
    for (const label of element.labels || []) parts.push(label.innerText.replace(element.innerText || '', ''));
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) for (const id of labelledBy.split(/\\s+/)) parts.push(document.getElementById(id)?.innerText || '');
    parts.push(element.getAttribute('aria-label'), element.getAttribute('placeholder'), element.getAttribute('autocomplete'), element.name, element.id);
    return parts.filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim().slice(0, 300);
  };
  const out = [];
  let index = 0;
  // A control that is no longer listed must not keep a tag that now belongs to another one.
  for (const old of document.querySelectorAll('[data-jobpilot-ref]')) old.removeAttribute('data-jobpilot-ref');
  // Ashby-style yes/no questions are button pairs, not inputs. They are listed (as choices for the user) so the
  // review shows them, but never clicked: answering a question like that is the candidate's decision.
  for (const group of document.querySelectorAll('[class*="application-form-field-entry"], fieldset, [role="group"], [role="radiogroup"]')) {
    const buttons = [...group.querySelectorAll('button')].filter((button) => /^(yes|no)$/i.test(button.innerText.trim()));
    if (buttons.length !== 2 || group.querySelector('input:not([type=hidden]), textarea, select') || !group.getClientRects().length) continue;
    const label = (group.querySelector('label, legend, [class*="label"]')?.innerText || group.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
    if (!label) continue;
    const ref = String(index++);
    group.setAttribute('data-jobpilot-ref', ref);
    const pressed = buttons.find((button) => button.getAttribute('aria-pressed') === 'true' || /selected|active/i.test(button.className));
    out.push({ ref, kind: 'radio', label, required: /\\*\\s*$/.test(label) || group.getAttribute('aria-required') === 'true', currentValue: pressed ? 'on' : '', options: undefined });
  }
  for (const element of document.querySelectorAll('input, textarea, select')) {
    if (element.disabled || element.readOnly || skip.includes(element.type)) continue;
    // File inputs are often visually hidden behind a styled button; keep them.
    if (element.type !== 'file' && !element.getClientRects().length) continue;
    // React dropdowns add an invisible "required" helper input; it is not a question.
    if (element.type !== 'file' && element.getAttribute('aria-hidden') === 'true' && element.tabIndex < 0) continue;
    const ref = String(index++);
    element.setAttribute('data-jobpilot-ref', ref);
    const kind = element.tagName === 'TEXTAREA' ? 'textarea' : element.tagName === 'SELECT' ? 'select' : (kinds[element.type] || 'other');
    out.push({
      ref, kind, label: labelOf(element),
      required: element.required || element.getAttribute('aria-required') === 'true' || (kind === 'file' && Boolean(element.closest('[role=group][aria-required=true]'))),
      combobox: element.tagName === 'INPUT' && element.getAttribute('role') === 'combobox',
      currentValue: kind === 'file' ? (element.files && element.files.length ? 'file' : '') : (kind === 'checkbox' || kind === 'radio') ? (element.checked ? 'on' : '') : String(element.value || ''),
      options: element.tagName === 'SELECT' ? [...element.options].filter((option) => option.value).map((option) => ({ value: option.value, text: option.text.trim() })).slice(0, 300) : undefined,
      // Identity for the "same field?" check: name and id survive re-renders even when a widget rewrites the label.
      identity: (element.name || element.id) ? element.tagName + '|' + element.type + '|' + element.name + '|' + element.id : '',
    });
  }
  return out.slice(0, 200);
})()`;

// Visible challenge widgets and sign-in walls. Invisible reCAPTCHA badges do not block filling.
const CHALLENGE_SCRIPT = `(() => {
  const visible = (element) => { const box = element.getBoundingClientRect(); return box.width >= 50 && box.height >= 50; };
  const frames = [...document.querySelectorAll('iframe')].filter((frame) => /recaptcha\\/api2\\/(anchor|bframe)|hcaptcha\\.com|challenges\\.cloudflare\\.com/.test(frame.src) && visible(frame));
  if (frames.length || [...document.querySelectorAll('.cf-turnstile, .h-captcha')].some(visible)) return 'VISIBLE_CHALLENGE';
  if (document.querySelector('input[type=password]')) return 'LOGIN_REQUIRED';
  return 'NONE';
})()`;

// True once the page shows a usable form control, a password field or a challenge widget (anything listFields or
// detectChallenge would act on). Hidden inputs do not count.
const FORM_READY_SCRIPT = `(() => {
  const usable = [...document.querySelectorAll('input:not([type=hidden]), textarea, select')].some((element) => element.getClientRects().length);
  return usable || Boolean(document.querySelector('iframe[src*="hcaptcha"], iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare"], .cf-turnstile, .h-captcha'));
})()`;

// For evaluation logs only: what made detectChallenge() see a check (frame hosts and sizes, widget classes and modes).
const CHALLENGE_EVIDENCE_SCRIPT = `(() => {
  const size = (element) => { const box = element.getBoundingClientRect(); return Math.round(box.width) + 'x' + Math.round(box.height); };
  const frames = [...document.querySelectorAll('iframe')].filter((frame) => /recaptcha|hcaptcha|challenges\\.cloudflare/.test(frame.src))
    .map((frame) => { let host = ''; try { host = new URL(frame.src).hostname + new URL(frame.src).pathname.slice(0, 30); } catch {} return 'iframe ' + host + ' ' + size(frame); });
  const widgets = [...document.querySelectorAll('.cf-turnstile, .h-captcha, [data-hcaptcha-widget-id], [data-sitekey]')]
    .map((element) => (element.className || element.tagName) + ' size=' + (element.getAttribute('data-size') || '-') + ' ' + size(element));
  const password = [...document.querySelectorAll('input[type=password]')].filter((element) => element.getClientRects().length).length;
  return [...frames, ...widgets, password ? 'password fields: ' + password : ''].filter(Boolean).join('; ').slice(0, 500);
})()`;

const selectorFor = (ref: string) => {
  if (!/^\d{1,3}$/.test(ref)) throw new Error('Unexpected field ref.');
  return `[data-jobpilot-ref="${ref}"]`;
};

export async function openStagehandSession(options: StagehandSessionOptions = {}): Promise<BrowserSession> {
  const { localBrowser, Stagehand } = await import('@browserbasehq/stagehand');
  const browser = await localBrowser.launch({
    headless: options.headless ?? true,
    executablePath: options.executablePath,
    viewport: { width: 1280, height: 1600 },
    acceptDownloads: false,
    ...(options.disableSandbox ? { chromiumSandbox: false } : {}),
  });
  let stagehand: Awaited<ReturnType<typeof Stagehand.create>> | null = null;
  try {
    // v4 attaches the browser through create(); the model is only used by observe() (AI locator).
    stagehand = await Stagehand.create(options.aiModel ? { browser, model: options.aiModel as never } : { browser } as never);
    const aiEnabled = Boolean(options.aiModel);
    const [page] = await browser.context.pages();
    if (!page) throw new Error('Chrome opened without a page.');
    const timeout = options.navigationTimeoutMs ?? 30_000;
    // Forms change while they are being filled: controls re-render, move, appear or vanish (answering Greenhouse's phone
    // box removes a helper input; uploading a CV removes the upload box), which shifts every position after them. Before
    // every action the controls are listed again and the planned one is found by what it is, not where it was. If it is
    // gone, or no longer told apart from a look-alike, nothing is written and the field is left for the user.
    // Identity is tag, type, name and id when the control has a name or id (stable through re-renders and widgets that
    // rewrite their label, such as phone inputs with a country picker); otherwise the label.
    const planned = new Map<string, { identity: string; nth: number; of: number }>();
    const combos = new Set<string>();
    const chosen = new Map<string, { value: string; option: string }>();
    const uploads = new Map<string, string>();
    const identityOf = (field: FormField & { identity?: string }) => field.identity || `label:${field.label}`;
    class FieldMovedError extends Error { constructor() { super('The form changed under this field.'); this.name = 'FieldMovedError'; } }
    /** The planned field's selector in the page as it is now, or null. */
    const locate = async (ref: string) => {
      const want = planned.get(ref);
      const same = (await page.evaluate(LIST_FIELDS_SCRIPT) as FormField[]).filter((field) => identityOf(field) === want?.identity);
      return want && same.length === want.of ? selectorFor(same[want.nth].ref) : null;
    };
    const guarded = async (ref: string, action: (selector: string) => Promise<unknown>) => {
      const selector = await locate(ref);
      if (!selector) throw new FieldMovedError();
      await action(selector);
    };
    // Upload boxes are often replaced by the uploaded file's name, so that name, shown where the box was, is the proof.
    const showsUpload = async (ref: string) => {
      const name = uploads.get(ref);
      for (let attempt = 0; name && attempt < 25; attempt++) {
        const shown = await page.evaluate(`(document.querySelector('[data-jobpilot-upload="${ref}"]')?.innerText || '').includes(${JSON.stringify(name)})`);
        if (shown) return name;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return '';
    };
    return {
      async open(url) {
        await page.goto(url, { timeout } as never);
        await page.waitForLoadState('domcontentloaded', timeout).catch(() => undefined);
        // Single-page apps (Ashby and many career sites) build the form with JavaScript after the page loads.
        // Wait until a visible form control or a verification check appears, up to formWaitMs.
        const deadline = Date.now() + (options.formWaitMs ?? 15_000);
        while (Date.now() < deadline) {
          const ready = await page.evaluate(FORM_READY_SCRIPT).catch(() => false) as boolean;
          if (ready) break;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return { finalUrl: await page.url() };
      },
      async challengeEvidence() { return String(await page.evaluate(CHALLENGE_EVIDENCE_SCRIPT).catch(() => '')); },
      async detectChallenge() { return await page.evaluate(CHALLENGE_SCRIPT) as ChallengeState; },
      async listFields() {
        const fields = await page.evaluate(LIST_FIELDS_SCRIPT) as FormField[];
        planned.clear(); combos.clear(); chosen.clear(); uploads.clear();
        for (const field of fields) {
          const same = fields.filter((other) => identityOf(other) === identityOf(field));
          planned.set(field.ref, { identity: identityOf(field), nth: same.indexOf(field), of: same.length });
          if (field.combobox) combos.add(field.ref);
        }
        // The identity is internal to this adapter; the planner and reports never see it.
        return fields.map(({ identity: _identity, ...field }: FormField & { identity?: string }) => field);
      },
      async fill(ref, value) {
        await guarded(ref, async (selector) => {
          if (!combos.has(ref)) return page.locator(selector).fill(value);
          const option = await chooseOption(page as never, selector, value);
          if (option) chosen.set(ref, { value, option });
        });
      },
      async selectOption(ref, value) { await guarded(ref, (selector) => page.locator(selector).selectOption(value)); },
      async upload(ref, path) {
        await guarded(ref, async (selector) => {
          await page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); (e.closest('[role=group], fieldset') || e.parentElement).setAttribute('data-jobpilot-upload', ${JSON.stringify(ref)}); })()`);
          await page.locator(selector).setInputFiles(path);
          uploads.set(ref, basename(path));
        });
      },
      async currentUrl() { return await page.url(); },
      async readValue(ref) {
        // Read back only from the same field; anything else counts as "did not stick".
        const selector = await locate(ref);
        if (!selector) return await showsUpload(ref);
        const choice = chosen.get(ref);
        if (choice) return await showsOption(page as never, selector, choice.option) ? choice.value : '';
        const value = await page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return ''; return e.type === 'file' ? (e.files && e.files.length ? e.files[0].name : '') : String(e.value || ''); })()`) as string;
        return value || await showsUpload(ref);
      },
      locateField: aiEnabled ? async (description) => {
        const { data } = await stagehand!.observe(`Find the form input where an applicant enters their ${description.slice(0, 80)}`);
        const selector = data[0]?.selector;
        if (!selector) return null;
        // Map the model's selector back to one of our tagged fields; anything else is ignored.
        const query = selector.replace(/^xpath=/, '');
        return await page.evaluate(`(() => { const s = ${JSON.stringify(query)}; let e = null;
          try { e = document.querySelector(s); } catch {}
          if (!e) { try { e = document.evaluate(s, document, null, 9, null).singleNodeValue; } catch {} }
          return e && e.getAttribute ? e.getAttribute('data-jobpilot-ref') : null; })()`) as string | null;
      } : undefined,
      submit: options.allowSubmit ? () => submitForm(page as never) : undefined,
      async screenshot() { return await page.screenshot({ fullPage: true } as never); },
      async close() {
        await stagehand?.close().catch(() => undefined);
        await browser.close();
      },
    };
  } catch (error) {
    await stagehand?.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    throw error;
  }
}
