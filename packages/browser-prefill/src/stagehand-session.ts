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
import { findSubmitButton, submitForm } from './stagehand-submit.ts';
import { NETWORK_HOLD_SCRIPT, nextStep, openApplication } from './stagehand-navigate.ts';
import { chooseOption, pressChoices, pressedChoices, readOptions, showsOption, showsPhone } from './stagehand-options.ts';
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
  const kinds = { text: 'text', email: 'email', tel: 'tel', url: 'url', number: 'number', search: 'text', date: 'text', file: 'file', checkbox: 'checkbox', radio: 'radio', password: 'password' };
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
      // Ashby titles its fieldsets with a <label> that belongs to none of the choices.
      const legend = group.querySelector('legend') || [...group.querySelectorAll('label')].find((label) => !label.control && !hasControl(label));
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
  // What a person reads beside the control, without its placeholder, name or id.
  const captionOf = (element) => {
    const labels = [...(element.labels || [])].map((label) => label.innerText.replace(element.innerText || '', '')).join(' ');
    const labelledBy = (element.getAttribute('aria-labelledby') || '').split(/\\s+/).filter((id) => id && id !== element.id).map((id) => document.getElementById(id)?.innerText || '').join(' ');
    return clean(labels) || clean(labelledBy) || clean(element.getAttribute('aria-label')) || nearbyCaption(element);
  };
  const labelOf = (element) => {
    const parts = [];
    for (const label of element.labels || []) parts.push(label.innerText.replace(element.innerText || '', ''));
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) for (const id of labelledBy.split(/\\s+/)) parts.push(document.getElementById(id)?.innerText || '');
    parts.push(element.getAttribute('aria-label'));
    if (!parts.some((part) => clean(part))) parts.push(nearbyCaption(element));
    // Upload boxes are often named for the widget ("file-input"); the text above says what to upload.
    if (element.type === 'file' && parts.some((part) => clean(part))) parts.push(nearbyCaption(element));
    parts.push(element.getAttribute('placeholder'), element.getAttribute('autocomplete'), element.name, element.id);
    return clean(parts.filter(Boolean).join(' ')).slice(0, 300);
  };
  const out = [];
  let index = 0;
  // Tags from an earlier listing (a previous step, or a control that is gone) must not be shared with another field.
  for (const old of document.querySelectorAll('[data-jobpilot-ref]')) old.removeAttribute('data-jobpilot-ref');
  for (const old of document.querySelectorAll('[data-jobpilot-choice]')) old.removeAttribute('data-jobpilot-choice');
  const REQUIRED = /([*✱]|\\((required|erforderlich|pflichtfeld|obligatoire|obligatorio|verplicht)\\))\\s*$/i;
  // Questions answered by choosing: one field per question, with its choices as options. The choices are tagged in
  // the same order, for stagehand-options.ts to press when the user has an answer.
  const inGroup = new Set();
  const textOfChoice = (choice) => clean((choice.labels && choice.labels.length ? [...choice.labels].map((label) => label.innerText).join(' ') : '') || choice.getAttribute('aria-label') || choice.innerText || choice.value);
  const shownChoice = (choice) => choice.getClientRects().length > 0 || [...(choice.labels || [])].some((label) => label.getClientRects().length);
  const addChoices = (kind, question, choices, required, anchor) => {
    for (const choice of choices) inGroup.add(choice);
    const ref = String(index++);
    anchor.setAttribute('data-jobpilot-ref', ref);
    choices.forEach((choice) => choice.setAttribute('data-jobpilot-choice', ref));
    const single = kind === 'checkbox' && choices.length === 1;
    const on = choices.some((choice) => choice.matches('input') ? choice.checked : choice.getAttribute('aria-checked') === 'true' || choice.getAttribute('aria-pressed') === 'true' || /(^|[^a-z])_?(selected|active|checked)/i.test(choice.className));
    const label = question.slice(0, 300);
    out.push({ ref, kind, label, question: label, required: required || REQUIRED.test(question), currentValue: on ? 'on' : '', choices: true,
      options: choices.map((choice) => single ? 'Yes' : textOfChoice(choice)).map((text) => ({ value: text, text })),
      identity: anchor.name ? kind + '|' + anchor.name + '|' + label : '' });
  };
  // Yes/no questions made of two buttons (Ashby). A hidden checkbox inside only mirrors the buttons.
  for (const group of document.querySelectorAll('[class*="application-form-field-entry"], fieldset, [role="group"], [role="radiogroup"]')) {
    const buttons = [...group.querySelectorAll('button')].filter((button) => /^(yes|no)$/i.test(button.innerText.trim()));
    if (buttons.length !== 2 || buttons.some((button) => inGroup.has(button)) || group.querySelector('input:not([type=hidden]):not([type=checkbox]), textarea, select') || !group.getClientRects().length) continue;
    const label = clean(group.querySelector('label, legend, [class*="label"]')?.innerText || group.getAttribute('aria-label'));
    if (!label) continue;
    for (const mirror of group.querySelectorAll('input[type=checkbox]')) inGroup.add(mirror);
    addChoices('radio', label, buttons, group.getAttribute('aria-required') === 'true' || Boolean(group.querySelector('[class*="required"]')), group);
  }
  for (const group of document.querySelectorAll('[role=radiogroup], [role=group]')) {
    const choices = [...group.querySelectorAll('[role=radio]:not(input), [role=checkbox]:not(input)')].filter((choice) => choice.getClientRects().length && !inGroup.has(choice));
    const label = choices.length > 1 ? clean((group.getAttribute('aria-labelledby') || '').split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ')) || clean(group.getAttribute('aria-label')) || nearbyCaption(group) : '';
    if (label) addChoices(choices[0].getAttribute('role'), label, choices, group.getAttribute('aria-required') === 'true', group);
  }
  for (const first of document.querySelectorAll('input[type=radio], input[type=checkbox]')) {
    if (inGroup.has(first) || first.disabled || !shownChoice(first)) continue;
    const set = first.closest('fieldset, [role=radiogroup], [role=group]');
    let choices = first.name ? [...document.getElementsByName(first.name)].filter((peer) => peer.type === first.type && peer.form === first.form && !peer.disabled && shownChoice(peer)) : [];
    // Checkbox lists often give every box its own name; the question around them is what makes them one field.
    if (choices.length < 2 && set && questionOf(first) && !set.querySelector('input:not([type=hidden]):not([type=radio]):not([type=checkbox]), textarea, select')) choices = [...set.querySelectorAll('input[type=' + first.type + ']')].filter((peer) => !peer.disabled && shownChoice(peer) && !inGroup.has(peer));
    if (!choices.length) choices = [first];
    const own = textOfChoice(first);
    // "Acknowledged" alone says nothing: the statement it answers is the text above it (Lever).
    const question = questionOf(first) || (choices.length === 1 && own.length < 40 ? nearbyCaption((first.labels && first.labels[0]) || first) : '');
    // A lone checkbox is a statement ("I agree…"): its own text is the question, answered yes or no.
    const label = choices.length > 1 ? question : clean([question, own].filter((part, i, all) => part && all.indexOf(part) === i).join(': '));
    addChoices(first.type, label || clean(first.name || first.id), choices, REQUIRED.test(question) || choices.some((choice) => choice.required || choice.getAttribute('aria-required') === 'true') || Boolean(set && set.getAttribute('aria-required') === 'true'), first);
  }
  // Menus opened by a button (Radix, Workday-like lists). Only beside other questions, never a site's language menu.
  for (const menu of document.querySelectorAll('button[aria-haspopup=listbox], [role=combobox]:not(input):not(select)')) {
    if (menu.disabled || !menu.getClientRects().length || !menu.closest('form') || menu.querySelector('input')) continue;
    const shown = clean(menu.innerText);
    const withoutValue = (text) => shown && text.endsWith(shown) ? clean(text.slice(0, -shown.length)) : text;
    const label = withoutValue(labelOf(menu));
    // The dialling code beside a phone box follows the number typed there.
    if (!label || /\\+\\d{1,4}\\b/.test(shown + ' ' + label)) continue;
    const ref = String(index++);
    menu.setAttribute('data-jobpilot-ref', ref);
    out.push({ ref, kind: 'text', label, question: withoutValue(captionOf(menu)), combobox: true, required: menu.getAttribute('aria-required') === 'true' || REQUIRED.test(captionOf(menu)),
      currentValue: menu.hasAttribute('data-placeholder') || /^(|-+|(please )?(select|choose)\\b.*|bitte\\b.*|.*ausw[aä]hlen.*|s[eé]lectionn?e.*|seleccion.*)$/i.test(shown) ? '' : shown, identity: menu.id || menu.getAttribute('name') ? 'menu|' + (menu.id || menu.getAttribute('name')) : '' });
  }
  for (const element of document.querySelectorAll('input, textarea, select')) {
    if (element.disabled || element.readOnly || skip.includes(element.type) || element.type === 'radio' || element.type === 'checkbox') continue;
    // File inputs are often visually hidden behind a styled button; keep them.
    if (element.type !== 'file' && !element.getClientRects().length) continue;
    // Not questions: the invisible "required" helper React dropdowns add, and boxes hidden from people to catch bots.
    if (element.type !== 'file' && element.closest('[aria-hidden=true]') && element.tabIndex < 0) continue;
    const ref = String(index++);
    element.setAttribute('data-jobpilot-ref', ref);
    const kind = element.tagName === 'TEXTAREA' ? 'textarea' : element.tagName === 'SELECT' ? 'select' : (kinds[element.type] || 'other');
    out.push({
      ref, kind, label: labelOf(element) + (element.type === 'date' ? ' (YYYY-MM-DD)' : ''), question: captionOf(element).slice(0, 280) + (element.type === 'date' ? ' (YYYY-MM-DD)' : ''),
      required: element.required || REQUIRED.test(captionOf(element)) || element.getAttribute('aria-required') === 'true' || (kind === 'file' && Boolean(element.closest('[role=group][aria-required=true]'))),
      currentValue: kind === 'file' ? (element.files && element.files.length ? 'file' : '') : String(element.value || ''),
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
  // Portals keep a full-size but invisible hCaptcha frame on every form (Lever) and a "protected by" badge (size=invisible).
  // Neither asks the applicant anything; only a check that is really shown stops the run.
  const visible = (element) => { const box = element.getBoundingClientRect(); return box.width >= 50 && box.height >= 50 && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); };
  const frames = [...document.querySelectorAll('iframe')].filter((frame) => /recaptcha\\/(api2|enterprise)\\/(anchor|bframe)|hcaptcha\\.com|challenges\\.cloudflare\\.com|captcha-delivery\\.com/.test(frame.src) && !/[?&]size=invisible/.test(frame.src) && visible(frame));
  // Cloudflare's full-page check ("Just a moment…") has no frame of its own.
  if (window._cf_chl_opt || document.querySelector('#challenge-form, #challenge-running, script[src*="/cdn-cgi/challenge-platform/"][src*="orchestrate"]')) return 'VISIBLE_CHALLENGE';
  if (frames.length || [...document.querySelectorAll('.cf-turnstile, .h-captcha')].some(visible)) return 'VISIBLE_CHALLENGE';
  if (document.querySelector('input[type=password]')) return 'LOGIN_REQUIRED';
  return 'NONE';
})()`;

const PORTAL_FRAMES = `
  const hints = ${JSON.stringify(PORTAL_HOST_HINTS).replace(/</g, '\\u003c')};
  const portalFrames = () => [...document.querySelectorAll('iframe[src]')].map((frame) => frame.src).filter((src) => {
    try { const host = new URL(src).hostname.toLowerCase(); return hints.hosts.includes(host) || hints.suffixes.some((suffix) => host.endsWith('.' + suffix)); }
    catch { return false; }
  });
  // Greenhouse and Ashby draw their frame from a script after the page loads (slowly, or not at all when the script is
  // blocked). Their documented embeds already name the job on the page: ?gh_jid=<id> or ?ashby_jid=<id> (or
  // data-jid) in the careers page, and the board in the embed script's address. The addresses built here are only
  // candidates: resolveAtsTarget re-checks every part before anything is opened.
  const pendingEmbeds = () => {
    // Once the script has drawn its frame, that frame is the form; a guess as well would count the same job twice.
    if (portalFrames().length) return [];
    const found = [];
    const query = new URLSearchParams(location.search);
    const scripts = [...document.querySelectorAll('script[src]')].map((script) => { try { return new URL(script.src); } catch { return null; } }).filter(Boolean);
    const ghJob = query.get('gh_jid');
    const ghBoard = scripts.find((src) => /^(job-)?boards\\.greenhouse\\.io$/.test(src.hostname) && src.pathname.startsWith('/embed/job_board'))?.searchParams.get('for');
    if (ghJob && ghBoard) found.push('https://boards.greenhouse.io/embed/job_app?for=' + encodeURIComponent(ghBoard) + '&token=' + encodeURIComponent(ghJob));
    const ashbyJob = document.getElementById('ashby_embed')?.getAttribute('data-jid') || query.get('ashby_jid');
    const ashbyBase = [window.__ashbyBaseJobBoardUrl, window.__Ashby && window.__Ashby.settings && window.__Ashby.settings.ashbyBaseJobBoardUrl,
      ...scripts.filter((src) => src.hostname === 'jobs.ashbyhq.com' && src.pathname.endsWith('/embed')).map((src) => src.origin + src.pathname.slice(0, -'/embed'.length))]
      .find((base) => typeof base === 'string' && /^https:\\/\\/jobs\\.ashbyhq\\.com\\/[^/?#]+$/.test(base));
    if (ashbyJob && ashbyBase) found.push(ashbyBase + '/' + encodeURIComponent(ashbyJob));
    return found;
  };`;
// True once the page shows a usable form control, a password field, a challenge widget or a known portal's embedded
// form (anything listFields, detectChallenge or embeddedForms would act on). Hidden inputs do not count.
const FORM_READY_SCRIPT = `(() => {${PORTAL_FRAMES}
  const usable = [...document.querySelectorAll('input:not([type=hidden]), textarea, select')].some((element) => element.getClientRects().length);
  return usable || portalFrames().length > 0 || pendingEmbeds().length > 0 || Boolean(document.querySelector('iframe[src*="hcaptcha"], iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare"], .cf-turnstile, .h-captcha, iframe[src*="captcha-delivery"]'));
})()`;
const EMBEDDED_FORMS_SCRIPT = `(() => {${PORTAL_FRAMES}
  return [...new Set([...portalFrames(), ...pendingEmbeds()])].slice(0, 10);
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
};

const selectorFor = (ref: string) => {
  if (!/^\d{1,3}$/.test(ref)) throw new Error('Unexpected field ref.');
  return `[data-jobpilot-ref="${ref}"]`;
};

// When Chrome starts too slowly, Stagehand rejects its call (handled by the caller) and a second promise nobody holds,
// which would end the whole worker. Only that one is ignored; anything else still stops the process as before.
const ignoreLateInitTimeout = (error: unknown) => { if (!/^Stagehand initialization timed out/.test((error as Error)?.message ?? '')) throw error; };

export async function openStagehandSession(options: StagehandSessionOptions = {}): Promise<BrowserSession> {
  const { localBrowser, Stagehand } = await import('@browserbasehq/stagehand');
  if (!process.listeners('unhandledRejection').includes(ignoreLateInitTimeout)) process.on('unhandledRejection', ignoreLateInitTimeout);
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
    // Forms change while they are being filled: controls re-render, move, appear or vanish (answering Greenhouse's phone
    // box removes a helper input; uploading a CV removes the upload box), which shifts every position after them. Before
    // every action the controls are listed again and the planned one is found by what it is, not where it was. If it is
    // gone, or no longer told apart from a look-alike, nothing is written and the field is left for the user.
    // Identity is tag, type, name and id when the control has a name or id (stable through re-renders and widgets that
    // rewrite their label, such as phone inputs with a country picker); otherwise the label.
    const planned = new Map<string, { identity: string; nth: number; of: number }>();
    const combos = new Set<string>();
    const chosen = new Map<string, { value: string; option: string }>();
    const uploads = new Map<string, { name: string; anywhere: boolean }>();
    const typed = new Map<string, string>();
    const choices = new Map<string, { texts: string[]; single: boolean }>();
    const identityOf = (field: FormField & { identity?: string }) => field.identity || `label:${field.label}`;
    class FieldMovedError extends Error { constructor() { super('The form changed under this field.'); this.name = 'FieldMovedError'; } }
    /** The planned field's ref in the page as it is now, or null. */
    const locateRef = async (ref: string) => {
      const want = planned.get(ref);
      const same = (await page.evaluate(LIST_FIELDS_SCRIPT) as FormField[]).filter((field) => identityOf(field) === want?.identity);
      return want && same.length === want.of ? same[want.nth].ref : null;
    };
    const locate = async (ref: string) => { const now = await locateRef(ref); return now === null ? null : selectorFor(now); };
    const guarded = async (ref: string, action: (selector: string) => Promise<unknown>) => {
      const selector = await locate(ref);
      if (!selector) throw new FieldMovedError();
      await action(selector);
    };
    // Upload boxes are often replaced by the uploaded file's name, so that name, shown where the box was, is the proof.
    const showsUpload = async (ref: string) => {
      const upload = uploads.get(ref);
      for (let attempt = 0; upload && attempt < 25; attempt++) {
        // Some sites list uploads elsewhere (Teamtailor); anywhere counts if the name was not on the page before.
        const shown = await page.evaluate(`((${upload.anywhere} ? document.body : document.querySelector('[data-jobpilot-upload="${ref}"]'))?.innerText || '').includes(${JSON.stringify(upload.name)})`);
        if (shown) return upload.name;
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
      async embeddedForms() { return await page.evaluate(EMBEDDED_FORMS_SCRIPT).catch(() => []) as string[]; },
      async challengeEvidence() { return String(await page.evaluate(CHALLENGE_EVIDENCE_SCRIPT).catch(() => '')); },
      async detectChallenge() { return await page.evaluate(CHALLENGE_SCRIPT) as ChallengeState; },
      async listFields() {
        const fields = await page.evaluate(LIST_FIELDS_SCRIPT) as FormField[];
        planned.clear(); combos.clear(); chosen.clear(); uploads.clear(); choices.clear(); typed.clear();
        for (const field of fields as Array<FormField & { choices?: boolean }>) {
          if (field.choices) choices.set(field.ref, { texts: field.options!.map((option) => option.text), single: field.kind === 'radio' });
          const same = fields.filter((other) => identityOf(other) === identityOf(field));
          planned.set(field.ref, { identity: identityOf(field), nth: same.indexOf(field), of: same.length });
          if (field.combobox) combos.add(field.ref);
        }
        // The identity is internal to this adapter; the planner and reports never see it.
        return fields.map(({ identity: _identity, choices: _choices, ...field }: FormField & { identity?: string; choices?: boolean }) => field);
      },
      async fill(ref, value) {
        await guarded(ref, async (selector) => {
          if (!combos.has(ref)) { await page.locator(selector).fill(value); typed.set(ref, value); return; }
          const option = await chooseOption(page as never, selector, value);
          if (option) chosen.set(ref, { value, option });
        });
      },
      async selectOption(ref, value) {
        const group = choices.get(ref);
        if (!group) return guarded(ref, (selector) => page.locator(selector).selectOption(value));
        const now = await locateRef(ref);
        if (now === null) throw new FieldMovedError();
        const wanted = value.split('\n').map((text) => group.texts.indexOf(text));
        if (wanted.includes(-1)) throw new Error('That choice is not offered.');
        await pressChoices(page as never, now, wanted, group.single);
      },
      async readOptions(ref) {
        const selector = await locate(ref);
        return selector ? await readOptions(page as never, selector) : [];
      },
      async upload(ref, path) {
        await guarded(ref, async (selector) => {
          await page.evaluate(([target, mark]: string[]) => { const e = document.querySelector(target); (e?.closest('[role=group], fieldset') || e?.parentElement)?.setAttribute('data-jobpilot-upload', mark); }, [selector, ref]);
          const name = basename(path);
          const anywhere = !await page.evaluate(`document.body.innerText.includes(${JSON.stringify(name)})`);
          await page.locator(selector).setInputFiles(path);
          uploads.set(ref, { name, anywhere });
        });
      },
      async currentUrl() { return await page.url(); },
      async readValue(ref) {
        // Read back only from the same field; anything else counts as "did not stick".
        const group = choices.get(ref);
        if (group) { const now = await locateRef(ref); return now === null ? '' : (await pressedChoices(page as never, now)).map((index) => group.texts[index]).join('\n'); }
        const selector = await locate(ref);
        if (!selector) return await showsUpload(ref);
        const choice = chosen.get(ref);
        if (choice) return await showsOption(page as never, selector, choice.option) ? choice.value : '';
        const value = await page.evaluate((target: string) => { const e = document.querySelector<HTMLInputElement>(target); return (e?.type === 'file' ? e.files?.[0]?.name : e?.value) || ''; }, selector) as string;
        const phone = typed.get(ref);
        if (phone && /^\+?[\d\s().-]{7,}$/.test(phone) && value !== phone && await showsPhone(page as never, selector, value, phone)) return phone;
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
      submit: options.allowSubmit ? (submitOptions?: { strict?: boolean; reachedLastStep?: boolean }) => submitForm(page as never, submitOptions) : undefined,
      openApplication: options.navigate === false ? undefined : (choose) => openApplication(page as never, { timeoutMs: timeout, choose }),
      submitButton: () => findSubmitButton(page as never),
      nextStep: options.navigate === false || options.navigate === 'entry' ? undefined : (choose, questions) => nextStep(page as never, { choose, questions }),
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
