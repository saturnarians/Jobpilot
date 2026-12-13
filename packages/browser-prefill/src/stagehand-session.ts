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
import type { FormField } from './field-plan.ts';
import type { BrowserSession, ChallengeState } from './prefill-rehearsal.ts';
import { submitForm } from './stagehand-submit.ts';
import { NETWORK_HOLD_SCRIPT, nextStep, openApplication } from './stagehand-navigate.ts';
import { chooseListOption, findOptionScript, shownChoiceScript, showsChoice } from './stagehand-options.ts';
import { PORTAL_HOST_HINTS } from './ats-portals.ts';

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
  /**
   * Follow Apply links/buttons from posting pages and walk multi-page forms (stagehand-navigate.ts). Default on.
   * 'entry' follows the way into the form but never clicks Next (used with made-up applicants in pnpm eval:forms,
   * where a site's own JavaScript Next button must not get a chance to send anything).
   */
  navigate?: boolean | 'entry';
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
    navigate: env.JOBPILOT_PREFILL_NAVIGATION !== 'false',
  };
}

// Runs inside the page. Tags each usable control with data-jobpilot-ref and reports its label the
// same way the extension's jobpilotLabelOf() does. Returns plain data only.
const LIST_FIELDS_SCRIPT = `(() => {
  const kinds = { text: 'text', email: 'email', tel: 'tel', url: 'url', number: 'number', search: 'text', file: 'file', checkbox: 'checkbox', radio: 'radio', password: 'password' };
  const skip = ['hidden', 'submit', 'button', 'reset', 'image'];
  const CONTROLS = 'input:not([type=hidden]), textarea, select';
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const hasControl = (node) => node.matches(CONTROLS) || Boolean(node.querySelector(CONTROLS));
  // Text of a caption element, without the text of any control, option list or button inside it.
  const captionText = (node) => {
    const parts = [];
    const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const parent = walk.currentNode.parentElement;
      if (parent && !parent.closest('select, textarea, button, option, script, style, [hidden]')) parts.push(walk.currentNode.nodeValue);
    }
    return clean(parts.join(' '));
  };
  // Unfamiliar sites often caption a field with a <div>/<span> instead of a <label>. The caption is the nearest text
  // before the control: its previous siblings, then its parents' previous siblings (up to four levels), stopping at
  // another control so one field never borrows another's caption.
  const nearbyCaption = (element) => {
    let node = element;
    for (let depth = 0; node && depth < 4; depth++) {
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (hasControl(sibling)) return '';
        const text = captionText(sibling);
        if (text) return text.length <= 200 ? text : '';
      }
      node = node.parentElement;
      if (!node || node.tagName === 'FORM' || node === document.body) return '';
    }
    return '';
  };
  // The question a radio button or checkbox answers: its fieldset legend, its group's label, or the caption before the
  // block holding every choice with the same name.
  const questionOf = (element) => {
    const group = element.closest('fieldset, [role=radiogroup], [role=group]');
    if (group) {
      const legend = group.querySelector('legend');
      const labelledBy = (group.getAttribute('aria-labelledby') || '').split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      const text = clean((legend && captionText(legend)) || labelledBy || group.getAttribute('aria-label') || '');
      if (text) return text;
    }
    if (!element.name) return '';
    const peers = [...document.getElementsByName(element.name)].filter((peer) => peer.type === element.type);
    if (peers.length < 2) return '';
    let block = element.parentElement;
    while (block && !peers.every((peer) => block.contains(peer))) block = block.parentElement;
    if (!block || block === document.body) return '';
    // The question is usually inside the block, above the first choice; otherwise just before the block.
    const inside = [];
    for (const child of block.children) {
      if (peers.some((peer) => child.contains(peer)) || hasControl(child)) break;
      inside.push(captionText(child));
    }
    const question = clean(inside.join(' '));
    return question && question.length <= 300 ? question : nearbyCaption(block);
  };
  const labelOf = (element) => {
    const parts = [];
    for (const label of element.labels || []) parts.push(label.innerText.replace(element.innerText || '', ''));
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) for (const id of labelledBy.split(/\\s+/)) parts.push(document.getElementById(id)?.innerText || '');
    parts.push(element.getAttribute('aria-label'));
    if (!parts.some((part) => clean(part))) parts.push(nearbyCaption(element));
    if (element.type === 'radio' || element.type === 'checkbox') {
      const question = questionOf(element);
      if (question && !parts.some((part) => clean(part) && question.includes(clean(part)))) parts.unshift(question + ':');
    }
    parts.push(element.getAttribute('placeholder'), element.getAttribute('autocomplete'), element.name, element.id);
    return clean(parts.filter(Boolean).join(' ')).slice(0, 300);
  };
  const out = [];
  let index = 0;
  // Tags from an earlier listing (a previous step of a multi-page form) would otherwise share refs with new fields.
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
    const ref = String(index++);
    element.setAttribute('data-jobpilot-ref', ref);
    const kind = element.tagName === 'TEXTAREA' ? 'textarea' : element.tagName === 'SELECT' ? 'select' : (kinds[element.type] || 'other');
    out.push({
      ref, kind, label: labelOf(element),
      required: element.required || element.getAttribute('aria-required') === 'true',
      currentValue: kind === 'file' ? (element.files && element.files.length ? 'file' : '') : (kind === 'checkbox' || kind === 'radio') ? (element.checked ? 'on' : '') : String(element.value || ''),
      options: element.tagName === 'SELECT' ? [...element.options].filter((option) => option.value).map((option) => ({ value: option.value, text: option.text.trim() })).slice(0, 300) : undefined,
      // A typeahead (role=combobox, or an input that drives a listbox): typing alone does not choose an option.
      combobox: element.tagName === 'INPUT' && (element.getAttribute('role') === 'combobox' || element.getAttribute('aria-autocomplete') === 'list'),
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

const PORTAL_FRAMES = `
  const hints = ${JSON.stringify(PORTAL_HOST_HINTS).replace(/</g, '\\u003c')};
  const portalFrames = () => [...document.querySelectorAll('iframe[src]')].map((frame) => frame.src).filter((src) => {
    try { const host = new URL(src).hostname.toLowerCase(); return hints.hosts.includes(host) || hints.suffixes.some((suffix) => host.endsWith('.' + suffix)); }
    catch { return false; }
  });`;
// True once the page shows a usable form control, a password field, a challenge widget or a known portal's embedded
// form (anything listFields, detectChallenge or embeddedForms would act on). Hidden inputs do not count.
const FORM_READY_SCRIPT = `(() => {${PORTAL_FRAMES}
  const usable = [...document.querySelectorAll('input:not([type=hidden]), textarea, select')].some((element) => element.getClientRects().length);
  return usable || portalFrames().length > 0 || Boolean(document.querySelector('iframe[src*="hcaptcha"], iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare"], .cf-turnstile, .h-captcha'));
})()`;
const EMBEDDED_FORMS_SCRIPT = `(() => {${PORTAL_FRAMES}
  return [...new Set(portalFrames())].slice(0, 10);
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

/** The finished in-page scripts, for the syntax test (tests/ai-form-fill.test.ts). */
export const IN_PAGE_SCRIPTS: Record<string, string> = {
  LIST_FIELDS_SCRIPT, CHALLENGE_SCRIPT, FORM_READY_SCRIPT, EMBEDDED_FORMS_SCRIPT, CHALLENGE_EVIDENCE_SCRIPT,
  CHOOSE_OPTION_SCRIPT: findOptionScript('0', 'Lagos, "NG"'), SHOWN_CHOICE_SCRIPT: shownChoiceScript('0'),
};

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
    await page.addInitScript(NETWORK_HOLD_SCRIPT);
    const timeout = options.navigationTimeoutMs ?? 30_000;
    // React and similar pages can re-render after listFields() tagged the controls: tags vanish, or a re-ordered form
    // ends up with different controls under the same tags. Before every action the controls are listed again (same DOM
    // order, cheap) and the action runs only if the control at that ref still has the label it was planned for. A value
    // can therefore never be written into, or read back from, a different field; that field is left for the user.
    // Identity is tag, type, name and id when the control has a name or id (stable through re-renders and widgets that
    // rewrite their label, such as phone inputs with a country picker); otherwise the label.
    const labels = new Map<string, string>();
    // Typeaheads seen by the last listFields(), and the option chosen in each (ref → planned value and option text).
    const comboboxes = new Set<string>();
    const chosen = new Map<string, { value: string; optionText: string }>();
    // Typeaheads whose list opened but had no single fitting option: the typed text is not an answer.
    const unchosen = new Set<string>();
    const identityOf = (field: FormField & { identity?: string }) => field.identity || `label:${field.label}`;
    class FieldMovedError extends Error { constructor() { super('The form changed under this field.'); this.name = 'FieldMovedError'; } }
    const stillSame = async (ref: string) => {
      const now = await page.evaluate(LIST_FIELDS_SCRIPT) as FormField[];
      const field = now.find((item) => item.ref === ref);
      return labels.has(ref) && Boolean(field) && identityOf(field!) === labels.get(ref);
    };
    const guarded = async (ref: string, action: () => Promise<unknown>) => {
      if (!await stillSame(ref)) throw new FieldMovedError();
      await action();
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
      async embeddedForms() { return await page.evaluate(EMBEDDED_FORMS_SCRIPT).catch(() => []) as string[]; },
      async challengeEvidence() { return String(await page.evaluate(CHALLENGE_EVIDENCE_SCRIPT).catch(() => '')); },
      async detectChallenge() { return await page.evaluate(CHALLENGE_SCRIPT) as ChallengeState; },
      async listFields() {
        const fields = await page.evaluate(LIST_FIELDS_SCRIPT) as FormField[];
        labels.clear(); comboboxes.clear(); chosen.clear(); unchosen.clear();
        for (const field of fields as Array<FormField & { combobox?: boolean }>) {
          labels.set(field.ref, identityOf(field));
          if (field.combobox) comboboxes.add(field.ref);
        }
        // Identity and the typeahead flag are internal to this adapter; the planner and reports never see them.
        return fields.map(({ identity: _identity, combobox: _combobox, ...field }: FormField & { identity?: string; combobox?: boolean }) => field);
      },
      async fill(ref, value) {
        await guarded(ref, () => page.locator(selectorFor(ref)).fill(value));
        if (!comboboxes.has(ref)) return;
        // A typeahead keeps nothing until an option is chosen: choose it only when exactly one option fits.
        const choice = await chooseListOption(page as never, ref, value);
        if (choice.chosen) chosen.set(ref, { value, optionText: choice.optionText });
        // No list at all: a free-text field that merely calls itself a combobox; the typed text is the answer.
        else if (choice.reason !== 'no list') unchosen.add(ref);
      },
      async selectOption(ref, value) { await guarded(ref, () => page.locator(selectorFor(ref)).selectOption(value)); },
      async upload(ref, path) { await guarded(ref, () => page.locator(selectorFor(ref)).setInputFiles(path)); },
      async currentUrl() { return await page.url(); },
      async readValue(ref) {
        // Read back only from the same field; anything else counts as "did not stick".
        if (!await stillSame(ref)) return '';
        if (unchosen.has(ref)) return '';
        const choice = chosen.get(ref);
        // A chosen typeahead option counts as the planned value only while the field shows that option.
        if (choice) return showsChoice(String(await page.evaluate(shownChoiceScript(ref)).catch(() => '')), choice.optionText) ? choice.value : '';
        const selector = selectorFor(ref);
        return await page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return ''; return e.type === 'file' ? (e.files && e.files.length ? e.files[0].name : '') : String(e.value || ''); })()`) as string;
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
      submit: options.allowSubmit ? (submitOptions?: { strict?: boolean; reachedLastStep?: boolean }) => submitForm(page as never, submitOptions) : undefined,
      openApplication: options.navigate === false ? undefined : () => openApplication(page as never, { timeoutMs: timeout }),
      nextStep: options.navigate === false || options.navigate === 'entry' ? undefined : () => nextStep(page as never),
      async screenshot() { return await page.screenshot({ fullPage: true } as never); },
      async joinScreenshots(shots) {
        // The fill is over: the same tab draws its pictures under each other, so the review shows every page.
        await page.goto('about:blank', { timeout } as never);
        const height = await page.evaluate(async (images: string[]) => {
          document.body.style.margin = '0';
          for (const data of images) {
            const image = new Image();
            image.style.cssText = 'display:block;width:100%;border-bottom:4px solid #000';
            image.src = `data:image/png;base64,${data}`;
            await image.decode();
            document.body.append(image);
          }
          return document.documentElement.scrollHeight * devicePixelRatio;
        }, shots.map((shot) => Buffer.from(shot).toString('base64')));
        // A busy Chrome can capture before the last picture is laid out: a shorter picture (PNG height, bytes 20-23) misses a page.
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const joined = await page.screenshot({ fullPage: true } as never);
          if (Buffer.from(joined).readUInt32BE(20) >= height - 2) return joined;
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        throw new Error('The pages could not be pictured together.');
      },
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
