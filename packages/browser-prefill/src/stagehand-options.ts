/**
 * Dropdowns built from a text box and a list (role=combobox: country, location, school and yes/no pickers on Greenhouse
 * and other React forms). They open only on a click and keep nothing until an option is chosen, so typing alone looks
 * filled and is then lost.
 *
 * An option is chosen only when exactly one fits the planned value; otherwise the box is cleared and left for the user.
 * The only clicks are on that text box and on its own option, never a button, so nothing here can send a form. They live
 * in this file so stagehand-session.ts keeps having no click at all (tests/browser-prefill.test.ts).
 */
interface PageLike {
  evaluate(expression: string): Promise<unknown>;
  locator(selector: string): { click(): Promise<unknown>; fill(value: string): Promise<unknown> };
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim();
/** Country pickers show the dialling code: "Nigeria +234". */
const normalize = (text: string) => squash(text).replace(/ \+\d[\d -]*$/, '').toLowerCase();

/** Index of the one option that fits, or -1. "Austin, United States" fits "Austin, Texas, United States" if no other Austin does. */
export function pickOption(options: string[], value: string): number {
  const want = normalize(value);
  const only = (fits: (option: string) => boolean) => { const found = options.flatMap((option, index) => fits(normalize(option)) ? [index] : []); return found.length === 1 ? found[0] : -1; };
  const exact = only((option) => option === want);
  if (exact >= 0 || !want.includes(',')) return exact;
  const ends = (text: string) => { const parts = text.split(',').map((part) => part.trim()); return `${parts[0]}|${parts[parts.length - 1]}`; };
  return only((option) => ends(option) === ends(want));
}

/**
 * Types `value` into the dropdown at `selector` and chooses the fitting option; returns that option's text.
 * Returns null when no list ever opened: a plain text box that only calls itself a combobox keeps the typed text.
 */
export async function chooseOption(page: PageLike, selector: string, value: string, waitMs = 4_000): Promise<string | null> {
  const box = page.locator(selector);
  await box.click();
  await box.fill(value);
  const deadline = Date.now() + waitMs;
  let sawList = false;
  do {
    // Only the list this box says it controls: another widget's options (a phone country list) must never be clicked.
    const options = await page.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      const list = input && document.getElementById(input.getAttribute('aria-controls') || input.getAttribute('aria-owns') || '');
      for (const old of document.querySelectorAll('[data-jobpilot-option]')) old.removeAttribute('data-jobpilot-option');
      return list && [...list.querySelectorAll('[role=option]')].filter((option) => option.getClientRects().length && option.getAttribute('aria-disabled') !== 'true')
        .map((option, index) => { option.setAttribute('data-jobpilot-option', String(index)); return option.innerText; });
    })()`) as string[] | null;
    if (options) sawList = true;
    const index = pickOption(options ?? [], value);
    if (index >= 0) {
      await page.locator(`[data-jobpilot-option="${index}"]`).click();
      return squash(options![index]);
    }
    await new Promise((resolve) => setTimeout(resolve, 200)); // place lists load from the network
  } while (Date.now() < deadline);
  if (sawList) await box.fill('');
  await page.evaluate('document.activeElement && document.activeElement.blur()');
  if (sawList) throw new Error('No single option fits.');
  return null;
}

/**
 * True while the dropdown displays the chosen option, in the box itself or beside it (React selects empty the box).
 * Greenhouse's country picker shows a flag and only the dialling code.
 */
export async function showsOption(page: PageLike, selector: string, optionText: string): Promise<boolean> {
  const shown = await page.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    const texts = input ? [input.value] : [];
    // Up to the widget's edge: the first ancestor that also holds a label is the whole question, not the answer.
    for (let node = input && input.parentElement; node && !node.querySelector('label'); node = node.parentElement) texts.push(node.innerText);
    return texts;
  })()`) as string[];
  const dialCode = squash(optionText).match(/ (\+\d[\d -]*)$/)?.[1];
  return shown.some((text) => normalize(text ?? '').includes(normalize(optionText)) || (dialCode !== undefined && squash(text ?? '') === dialCode));
}
