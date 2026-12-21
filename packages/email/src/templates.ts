/**
 * Account email templates, rendered by JobPilot itself so any plain SMTP account (Gmail, Brevo, …) can send them.
 * Kept deliberately plain: a short text part plus a minimal HTML part, no images or tracking.
 */

export type AccountEmail =
  | { template: 'jobpilot-email-verification'; to: string; link?: string; token: string; expiresAt: string }
  | { template: 'jobpilot-password-reset'; to: string; link?: string; token: string; expiresAt: string }
  | { template: 'jobpilot-account-exists'; to: string; link?: string }
  | { template: 'jobpilot-daily-digest'; to: string; link: string; settingsLink: string; matches: number; forms: number };

export interface RenderedEmail { to: string; subject: string; text: string; html: string }

export function renderAccountEmail(email: AccountEmail): RenderedEmail {
  switch (email.template) {
    case 'jobpilot-email-verification':
      return build(email.to, 'Verify your JobPilot email', [
        'Confirm this address to finish creating your JobPilot account.',
      ], email.link ? { label: 'Verify my email', href: email.link } : undefined, tokenFallback(email), expiryLine(email.expiresAt),
      'If you did not sign up for JobPilot, ignore this email; no account is activated without it.');
    case 'jobpilot-password-reset':
      return build(email.to, 'Reset your JobPilot password', [
        'Someone asked to reset the password for this JobPilot account.',
      ], email.link ? { label: 'Choose a new password', href: email.link } : undefined, tokenFallback(email), expiryLine(email.expiresAt),
      'If this was not you, ignore this email. Your password stays the same, and the link stops working when it expires.');
    case 'jobpilot-account-exists':
      return build(email.to, 'Someone tried to sign up with your email', [
        'Someone tried to create a JobPilot account with this address, but you already have one.',
        'If it was you, sign in, or use "Forgot password" on the sign-in page.',
      ], email.link ? { label: 'Sign in to JobPilot', href: email.link } : undefined, undefined, undefined,
      'If it was not you, you do not need to do anything. Nothing about your account changed.');
    case 'jobpilot-daily-digest': {
      const waiting = [email.matches && plural(email.matches, 'new match', 'new matches'), email.forms && plural(email.forms, 'form ready for you', 'forms ready for you')].filter(Boolean).join(' and ');
      return build(email.to, `${waiting[0]!.toUpperCase()}${waiting.slice(1)} on JobPilot`, [
        `Since yesterday, JobPilot found ${waiting}.`,
        'Nothing is sent to an employer until you choose to.',
      ], { label: 'Open my queue', href: email.link }, undefined, undefined,
      `You get this at most once a day, only when something is waiting. Turn it off under Automation: ${email.settingsLink}`);
    }
  }
}

function build(to: string, subject: string, intro: string[], action: { label: string; href: string } | undefined,
  fallback: string | undefined, expiry: string | undefined, footer: string): RenderedEmail {
  const text = [...intro, action ? `${action.label}: ${action.href}` : undefined, fallback, expiry, footer, '— JobPilot']
    .filter(Boolean).join('\n\n');
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#1a1026;max-width:560px">
${intro.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n')}
${action ? `<p><a href="${escapeHtml(action.href)}" style="display:inline-block;padding:10px 16px;background:#1a1026;color:#fff;border-radius:8px;text-decoration:none">${escapeHtml(action.label)}</a></p>
<p style="font-size:13px;color:#555">Or paste this into your browser: ${escapeHtml(action.href)}</p>` : ''}
${fallback ? `<p style="font-size:13px;color:#555">${escapeHtml(fallback)}</p>` : ''}
${expiry ? `<p style="font-size:13px;color:#555">${escapeHtml(expiry)}</p>` : ''}
<p style="font-size:13px;color:#555">${escapeHtml(footer)}</p><p>— JobPilot</p></body></html>`;
  return { to, subject, text, html };
}

/** Used only when APP_ORIGIN is unset, so there is no link to give. */
function tokenFallback(email: { link?: string; token: string }): string | undefined {
  return email.link ? undefined : `Your one-time code: ${email.token}`;
}

function expiryLine(expiresAt: string): string {
  const minutes = Math.max(1, Math.round((Date.parse(expiresAt) - Date.now()) / 60_000));
  return minutes >= 120 ? `This link expires in about ${Math.round(minutes / 60)} hours.` : `This link expires in about ${minutes} minutes.`;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}
