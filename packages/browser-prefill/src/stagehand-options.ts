/**
 * Typeahead fields (role=combobox: location pickers, school and country lists on React forms). Typing a value only
 * filters the list; the site keeps nothing until an option is chosen, and clears the text when the field loses focus.
 *
 * After JobPilot types a planned value, this file clicks an option only when the choice is unambiguous:
 * - exactly one visible option reads the same as the value (ignoring case and spacing), or
 * - the list shows a single option and it contains the value ("Lagos" → "Lagos, Lagos State, Nigeria").
 * Several matches, no match or no list: nothing is clicked and the field is left for the user.
 *
 * Options are not buttons and cannot send a form. Like stagehand-navigate.ts and stagehand-submit.ts, this file
 * holds a click so that stagehand-session.ts itself has none.
 */
interface PageLike {
  evaluate<R = unknown>(expression: string): Promise<R>;
  locator(selector: string): { click(): Promise<void> };
}

export type OptionChoice = { chosen: true; optionText: string } | { chosen: false; reason: 'no list' | 'no match' | 'several matches' | 'field gone' };

const NORMALIZE = `const norm = (text) => String(text || '').replace(/\\s+/g, ' ').trim().toLowerCase();`;

export const findOptionScript = (ref: string, value: string) => `(() => {
  ${NORMALIZE}
  for (const old of document.querySelectorAll('[data-jobpilot-option]')) old.removeAttribute('data-jobpilot-option');
  const input = document.querySelector('[data-jobpilot-ref="${ref}"]');
  if (!input) return { state: 'field gone' };
  const want = norm(${JSON.stringify(value)});
  // The listbox this input controls, when the site says which; otherwise any visible list on the page.
  const ids = [input.getAttribute('aria-controls'), input.getAttribute('aria-owns')].join(' ').split(/\\s+/).filter(Boolean);
  const lists = ids.map((id) => document.getElementById(id)).filter(Boolean);
  const options = (lists.length ? lists : [document]).flatMap((root) => [...root.querySelectorAll('[role=option]')])
    .filter((option) => option.getClientRects().length && option.getAttribute('aria-disabled') !== 'true');
  if (!options.length) return { state: 'no list' };
  const exact = options.filter((option) => norm(option.innerText) === want);
  if (exact.length > 1) return { state: 'several matches' };
  const pick = exact[0] || (options.length === 1 && norm(options[0].innerText).includes(want) ? options[0] : null);
  if (!pick) return { state: 'no match' };
  pick.setAttribute('data-jobpilot-option', '1');
  return { state: 'found', text: pick.innerText.replace(/\\s+/g, ' ').trim() };
})()`;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Call right after typing `value` into the combobox tagged `ref`. Waits up to `waitMs` for the list to open. */
export async function chooseListOption(page: PageLike, ref: string, value: string, waitMs = 2_000): Promise<OptionChoice> {
  if (!/^\d{1,3}$/.test(ref)) throw new Error('Unexpected field ref.');
  const deadline = Date.now() + waitMs;
  let found: { state: string; text?: string } = { state: 'no list' };
  while (true) {
    found = await page.evaluate<{ state: string; text?: string }>(findOptionScript(ref, value));
    // A list that is still loading has no match yet; keep waiting until it settles or time runs out.
    if (found.state === 'found' || found.state === 'several matches' || found.state === 'field gone' || Date.now() >= deadline) break;
    await wait(200);
  }
  if (found.state !== 'found') return { chosen: false, reason: found.state as Exclude<OptionChoice, { chosen: true }>['reason'] };
  await page.locator('[data-jobpilot-option="1"]').click();
  return { chosen: true, optionText: found.text ?? value };
}

/**
 * What the combobox shows now: its own text, or the text of the widget around it (React selects show the chosen
 * option beside an emptied input). Used only to verify that the chosen option is the one displayed.
 */
export const shownChoiceScript = (ref: string) => `(() => {
  const input = document.querySelector('[data-jobpilot-ref="${ref}"]');
  if (!input) return '';
  if (String(input.value || '').trim()) return input.value;
  const box = input.closest('[class*="select" i], [class*="combobox" i], [class*="autocomplete" i]') || (input.parentElement && input.parentElement.parentElement);
  return box ? box.innerText : '';
})()`;

/** True when `shown` displays the chosen option (same text, ignoring case and spacing). */
export function showsChoice(shown: string, optionText: string): boolean {
  const norm = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();
  return Boolean(norm(optionText)) && norm(shown).includes(norm(optionText));
}
