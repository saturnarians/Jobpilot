/**
 * Email applications ("send your CV to jobs@company.com"). JobPilot never holds the user's Gmail login or OAuth token
 * (docs/architecture/data-boundaries.md), so it does not send the email: it prepares a draft the user opens in Gmail
 * (or any mail app) with one tap, attaches their CV and sends. An MCP client that has its own Gmail connector can use
 * the same address, subject and body to create the draft there (docs/features/remote-apply.md §Email).
 */

// Addresses that are never where applications go.
const NOT_FOR_APPLICATIONS = /^(no-?reply|do-?not-?reply|privacy|dpo|gdpr|legal|abuse|security|support|help|info|press|media|webmaster|postmaster|unsubscribe)@/i;
const PLACEHOLDER_DOMAIN = /@(example\.(com|org|net)|domain\.com|email\.com|company\.com|yourcompany\.com|test\.com)$/i;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;
const APPLY_CONTEXT = /\b(apply|application|applications|send|submit|email|e-mail|cv|resume|résumé|cover letter)\b/i;

/**
 * The address a posting asks applications to be sent to, or null. An address counts only when the text around it talks
 * about applying (within 120 characters), so a footer contact or a recruiter's signature is not mistaken for one.
 */
export function findApplyEmail(description: string): string | null {
  const text = description.replace(/<[^>]+>/g, ' ').replace(/&#64;|&commat;/gi, '@').slice(0, 100_000);
  for (const match of text.matchAll(EMAIL)) {
    const address = match[0].replace(/[.]+$/, '').toLowerCase();
    if (NOT_FOR_APPLICATIONS.test(address) || PLACEHOLDER_DOMAIN.test(address)) continue;
    const start = match.index ?? 0;
    const around = text.slice(Math.max(0, start - 120), start + match[0].length + 120);
    if (APPLY_CONTEXT.test(around)) return address;
  }
  return null;
}

/** Opens a new Gmail compose window with the fields filled. Attachments cannot be pre-filled by a link. */
export function gmailComposeUrl(to: string, subject: string, body: string): string {
  const url = new URL('https://mail.google.com/mail/');
  url.searchParams.set('view', 'cm');
  url.searchParams.set('fs', '1');
  url.searchParams.set('to', to);
  url.searchParams.set('su', subject);
  url.searchParams.set('body', body);
  return url.toString();
}

export function mailtoUrl(to: string, subject: string, body: string): string {
  return `mailto:${encodeURIComponent(to).replace(/%40/g, '@')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** Question/answer pairs from a SCREENING_ANSWERS material ("Q: …\nA: …" blocks), skipping questions left for the user. */
export function screeningPairs(content: string): Array<{ question: string; answer: string }> {
  return content.split(/\n\s*\n/).flatMap((block) => {
    const match = block.match(/^Q:\s*([\s\S]+?)\nA:\s*([\s\S]+)$/);
    if (!match || /^\[Needs your input/.test(match[2]!.trim())) return [];
    return [{ question: match[1]!.trim(), answer: match[2]!.trim() }];
  });
}
