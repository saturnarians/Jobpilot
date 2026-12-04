/**
 * Autopilot stored-login step (off unless JOBPILOT_AUTOPILOT_ATS_LOGIN and an encryption key are set).
 * Fills the page's single sign-in form by selector and presses its button. No model is involved, so the
 * password never leaves this process except into the portal's own password field.
 */
interface PageLike {
  evaluate<R = unknown>(expression: string): Promise<R>;
  locator(selector: string): { fill(value: string): Promise<void>; click(): Promise<void> };
}

// Tags the sign-in form's username field, password field and button. Returns false unless exactly one form fits.
const TAG_LOGIN_SCRIPT = `(() => {
  const passwords = [...document.querySelectorAll('input[type=password]')].filter((element) => element.getClientRects().length);
  if (passwords.length !== 1) return false;
  const password = passwords[0];
  const scope = password.closest('form') || document;
  const inputs = [...scope.querySelectorAll('input[type=email], input[type=text], input:not([type])')].filter((element) => element.getClientRects().length);
  const username = inputs.filter((element) => element.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
  const buttons = [...scope.querySelectorAll('button, input[type=submit]')].filter((element) => element.getClientRects().length && /sign ?in|log ?in|continue|submit/i.test(element.innerText || element.value || ''));
  if (!username || buttons.length < 1) return false;
  username.setAttribute('data-jobpilot-login', 'user');
  password.setAttribute('data-jobpilot-login', 'password');
  buttons[0].setAttribute('data-jobpilot-login', 'button');
  return true;
})()`;
const STILL_ON_LOGIN = `(() => !!document.querySelector('input[type=password]'))()`;

export async function loginWith(page: PageLike, username: string, password: string, timeoutMs = 15_000): Promise<void> {
  if (!await page.evaluate<boolean>(TAG_LOGIN_SCRIPT)) throw new Error('No single sign-in form was found.');
  await page.locator('[data-jobpilot-login="user"]').fill(username);
  await page.locator('[data-jobpilot-login="password"]').fill(password);
  await page.locator('[data-jobpilot-login="button"]').click();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try { if (!await page.evaluate<boolean>(STILL_ON_LOGIN)) return; } catch { /* navigating */ }
  }
}
