/**
 * Answering a question by choosing: dropdowns built from a text box or a button and a list (role=combobox, listbox
 * menus), radio buttons, checkboxes and yes/no button pairs.
 *
 * Dropdowns open only on a click and keep nothing until an option is chosen, so typing alone looks filled and is then
 * lost. An option is chosen only when exactly one fits the planned value; otherwise it is left for the user.
 *
 * These clicks answer a question, they never send a form: they go to the control itself or to one of its own options.
 * They live in this file so stagehand-session.ts keeps having no click at all (tests/browser-prefill.test.ts).
 */
import { sameMeaning } from './option-meanings.ts';
interface PageLike {
  evaluate<Arg = undefined>(expression: string | ((arg: Arg) => unknown), arg?: Arg): Promise<unknown>;
  locator(selector: string): { click(): Promise<unknown>; fill(value: string): Promise<unknown> };
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
/** Country pickers show the dialling code: "Nigeria +234". */
const normalize = (text: string) => squash(text).replace(/ \+\d[\d -]*$/, '').toLowerCase();

/**
 * Index of the one option that fits, or -1. "Austin, United States" fits "Austin, Texas, United States" if no other
 * Austin does; "Yes" fits "Yes, I am authorised" if it is the only option starting with yes; "Full-time" fits
 * "Full time (40h)" and "Nigeria" fits "NG" when no other option means the same.
 */
export function pickOption(options: string[], value: string): number {
  const want = normalize(value);
  const only = (fits: (option: string) => boolean) => { const found = options.flatMap((option, index) => fits(normalize(option)) ? [index] : []); return found.length === 1 ? found[0] : -1; };
  const exact = only((option) => option === want);
  if (exact >= 0) return exact;
  if (want === 'yes' || want === 'no') return only((option) => new RegExp(`^${want}\\b`).test(option));
  // "Full-time" = "Full time" = "FULL_TIME"; "Nigeria" = "NG"; "Remote" = "Work from home" (option-meanings.ts).
  // On the options as written: a code counts only in capitals ("NG"), which lower-casing would lose.
  const meant = options.flatMap((option, index) => sameMeaning(option, value) ? [index] : []);
  if (meant.length === 1) return meant[0]!;
  // Typing "Lagos" left one place, "Lagos, Lagos State, Nigeria".
  if (!want.includes(',')) return options.length === 1 && normalize(options[0]).startsWith(`${want},`) ? 0 : -1;
  const ends = (text: string) => { const parts = text.split(',').map((part) => part.trim()); return `${parts[0]}|${parts[parts.length - 1]}`; };
  return only((option) => ends(option) === ends(want));
}

// The options of the list the control names; when it names none, the options that were not on the page before the
// click. Another widget's open list (a phone country list) must never be used.
const optionsScript = (selector: string) => `(() => {
  const control = document.querySelector(${JSON.stringify(selector)});
  if (!control) return null;
  for (const old of document.querySelectorAll('[data-jobpilot-option]')) old.removeAttribute('data-jobpilot-option');
  const list = document.getElementById(control.getAttribute('aria-controls') || control.getAttribute('aria-owns') || '');
  const options = [...(list || document).querySelectorAll('[role=option]')].filter((option) => option.getClientRects().length
    && option.getAttribute('aria-disabled') !== 'true' && (list || !option.hasAttribute('data-jobpilot-before')));
  if (!list && !options.length) return null;
  return options.map((option, index) => { option.setAttribute('data-jobpilot-option', String(index)); return option.innerText; });
})()`;
const isTextBoxScript = (selector: string) => `(() => {
  for (const option of document.querySelectorAll('[role=option]')) option.toggleAttribute('data-jobpilot-before', option.getClientRects().length > 0);
  return document.querySelector(${JSON.stringify(selector)})?.tagName === 'INPUT';
})()`;
const BLUR = 'document.activeElement && document.activeElement.blur()';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Types `value` into the dropdown at `selector` (a menu button is only opened) and chooses the fitting option; returns
 * that option's text. Returns null when no list ever opened: a plain text box that only calls itself a combobox keeps
 * the typed text.
 */
export async function chooseOption(page: PageLike, selector: string, value: string, waitMs = 4_000): Promise<string | null> {
  const box = page.locator(selector);
  const typed = await page.evaluate(isTextBoxScript(selector)) as boolean;
  await box.click();
  if (typed) await box.fill(value);
  const deadline = Date.now() + waitMs;
  let sawList = false;
  do {
    const options = await page.evaluate(optionsScript(selector)) as string[] | null;
    if (options) sawList = true;
    const index = pickOption(options ?? [], value);
    if (index >= 0) {
      await page.locator(`[data-jobpilot-option="${index}"]`).click();
      return squash(options![index]);
    }
    await wait(200); // place lists load from the network
  } while (Date.now() < deadline);
  if (sawList && typed) await box.fill('');
  await page.evaluate(BLUR);
  if (sawList || !typed) throw new Error('No single option fits.');
  return null;
}

/** Opens a dropdown only to read what it offers, so the user can answer it in JobPilot. Nothing is chosen. */
export async function readOptions(page: PageLike, selector: string, waitMs = 1_500): Promise<string[]> {
  await page.evaluate(isTextBoxScript(selector));
  await page.locator(selector).click();
  let options: string[] = [];
  for (const deadline = Date.now() + waitMs; !options.length && Date.now() < deadline;) {
    await wait(200);
    options = (await page.evaluate(optionsScript(selector)) as string[] | null) ?? [];
  }
  await page.evaluate(BLUR);
  return options.map(squash).filter(Boolean);
}

/**
 * True while the dropdown displays the chosen option, in the box itself or beside it (React selects empty the box).
 * Greenhouse's country picker shows a flag and only the dialling code.
 */
export async function showsOption(page: PageLike, selector: string, optionText: string): Promise<boolean> {
  const shown = await page.evaluate(`(() => {
    const control = document.querySelector(${JSON.stringify(selector)});
    const texts = control ? [control.value, control.innerText] : [];
    // Up to the widget's edge: the first ancestor that also holds a label is the whole question, not the answer.
    for (let node = control && control.parentElement; node && !node.querySelector('label'); node = node.parentElement) texts.push(node.innerText);
    return texts;
  })()`) as string[];
  const dialCode = squash(optionText).match(/ (\+\d[\d -]*)$/)?.[1];
  return shown.some((text) => normalize(text ?? '').includes(normalize(optionText)) || (dialCode !== undefined && squash(text ?? '') === dialCode));
}

/**
 * True when a phone box holds the number that was typed, spaced its own way, or without the country code while the
 * widget around it shows that code ("+234" on a flag button).
 */
export async function showsPhone(page: PageLike, selector: string, shown: string, planned: string): Promise<boolean> {
  const digits = (text: string) => text.replace(/\D/g, '');
  if (digits(shown) === digits(planned)) return true;
  const code = digits(planned).slice(0, -digits(shown).length);
  if (digits(shown).length < 6 || !planned.startsWith('+') || !digits(planned).endsWith(digits(shown))) return false;
  const beside = await page.evaluate((target: string) => { let node = document.querySelector<HTMLElement>(target); const texts: Array<string | null> = [];
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) for (const one of [node, ...node.querySelectorAll<HTMLElement>('button,[aria-label]')]) texts.push(one.innerText, one.getAttribute('aria-label'));
    return texts.filter(Boolean).join(' '); }, selector) as string;
  return new RegExp(`\\+${code}(?!\\d)`).test(beside);
}

// Choices are tagged data-jobpilot-choice="<ref>" by the field listing, in the order of the field's options.
const CHOSEN = `(choice) => choice.matches('input') ? choice.checked
  : choice.getAttribute('aria-checked') === 'true' || choice.getAttribute('aria-pressed') === 'true' || /(^|[^a-z])_?(selected|active|checked)/i.test(choice.className)`;

/** Presses the named choices (positions in the field's options) and, for checkboxes, releases the others. */
export async function pressChoices(page: PageLike, ref: string, wanted: number[], single: boolean): Promise<void> {
  // The element's own click, not a mouse position: a consent label often has a link in the middle of it.
  await page.evaluate(`(() => {
    const chosen = ${CHOSEN};
    [...document.querySelectorAll('[data-jobpilot-choice="${ref}"]')].forEach((choice, index) => {
      const want = ${JSON.stringify(wanted)}.includes(index);
      if (want !== chosen(choice) && (want || !${single})) choice.click();
    });
  })()`);
}

/** Positions of the choices selected now. */
export async function pressedChoices(page: PageLike, ref: string): Promise<number[]> {
  return await page.evaluate(`(() => { const chosen = ${CHOSEN};
    return [...document.querySelectorAll('[data-jobpilot-choice="${ref}"]')].flatMap((choice, index) => chosen(choice) ? [index] : []); })()`) as number[];
}
