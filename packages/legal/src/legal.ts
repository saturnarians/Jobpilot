/**
 * Privacy policy and terms (docs/operations/legal.md). The text lives in packages/legal/content/*.md; the operator
 * (whoever runs this JobPilot) fills in who they are through JOBPILOT_OPERATOR_* settings, and the list of outside
 * services is built from the same settings the app uses, so the policy names exactly the providers in use.
 *
 * Not legal advice: the operator should have the text reviewed for their situation.
 */
import { readFileSync } from 'node:fs';
import { AI_STAGE_NAMES, stageEnv, type AiStage } from '../../generation/src/text-generation.ts';
import { renderMarkdown } from './markdown.ts';

/** Bump when the meaning of either document changes; recorded on each account at sign-up. */
export const LEGAL_VERSION = '2026-12-14';
const EFFECTIVE = '14 December 2026';

export interface Operator {
  name: string;
  email: string;
  address: string | null;
  dpoEmail: string | null;
  jurisdiction: string;
  /** False when the operator has not filled in who they are; the pages say so and `pnpm doctor` fails in production. */
  complete: boolean;
}

export function readOperator(env: Record<string, string | undefined> = process.env): Operator {
  const name = env.JOBPILOT_OPERATOR_NAME?.trim() || '';
  const email = env.JOBPILOT_PRIVACY_EMAIL?.trim() || '';
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('JOBPILOT_PRIVACY_EMAIL must be an email address.');
  const dpo = env.JOBPILOT_DPO_EMAIL?.trim() || null;
  if (dpo && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(dpo)) throw new Error('JOBPILOT_DPO_EMAIL must be an email address.');
  return {
    name: name || 'the operator of this JobPilot service (name not yet set)',
    email: email || 'the address the operator has not yet set',
    address: env.JOBPILOT_OPERATOR_ADDRESS?.trim() || null,
    dpoEmail: dpo,
    jurisdiction: env.JOBPILOT_LEGAL_JURISDICTION?.trim() || 'Lagos State, Nigeria',
    complete: Boolean(name && email),
  };
}

/** What the AI provider receives; one sentence for every provider (generation purposes in packages/generation). */
const AI_USE = 'Receives your CV and profile details with the job description when you tailor a CV, draft a cover letter, an answer or a warm-intro note, or score jobs; the search chat messages you send; the full text of a CV when you choose to read it with AI; while AI generation is on in your settings, the points of your CV each time a form is filled, to word them for that job; and, for form filling, the labels on a form and the names of your facts (such as "email"), never their values.';

/** What each stage's own provider receives (AI_STAGES in packages/generation). */
const STAGE_USE: Record<AiStage, { name: string; use: string }> = {
  FIND: { name: 'AI job search and scoring', use: 'Receives your target titles, skills and a short summary with job descriptions, the search chat messages you send, and the text of job pages you paste.' },
  TAILOR: { name: 'AI CV and cover letter writing', use: 'Receives your profile and CV details with the job description when you tailor a CV or draft a cover letter or an answer, and, while AI generation is on in your settings, the points of your CV each time a form is filled, to word them for that job.' },
  FILL: { name: 'AI form filling', use: 'Receives the labels on a form and the names of your facts (such as "email"), never their values.' },
};

/** The outside company behind an AI provider setting, or null for a model on the operator's own machine. */
function aiCompany(provider: string, baseUrl: string | undefined): string | null {
  if (provider === 'gemini') return 'Google (Gemini API)';
  if (provider === 'openai') return 'OpenAI';
  if (provider !== 'openai-compatible') return null;
  try { return new URL(baseUrl ?? '').host || 'the AI service configured by the operator'; } catch { return 'the AI service configured by the operator'; }
}

/** Outside services that receive personal data, from the live configuration. Each line: who, what, why. */
export function processorsFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  const list: string[] = [
    '**Hosting:** the server this JobPilot runs on, chosen by the operator. It stores everything listed above.',
  ];
  const ai = env.JOBPILOT_LLM_PROVIDER?.trim() || (env.JOBPILOT_GEMINI_API_KEY ? 'gemini' : '');
  const stages = AI_STAGE_NAMES.flatMap((stage) => {
    const own = stageEnv(env, stage);
    const company = own.JOBPILOT_LLM_PROVIDER ? aiCompany(own.JOBPILOT_LLM_PROVIDER, own.JOBPILOT_LLM_BASE_URL) : null;
    return company ? [`**${STAGE_USE[stage].name}:** ${company}. ${STAGE_USE[stage].use}`] : [];
  });
  const company = ai ? aiCompany(ai, env.JOBPILOT_LLM_BASE_URL) : null;
  if (company) list.push(`**AI drafting and scoring:** ${company}. ${AI_USE}`);
  else if (ai) list.push(`**AI drafting and scoring:** a model running on the operator's own machine; ${stages.length ? 'only the AI services listed next receive anything' : 'nothing is sent to an outside AI company'}.`);
  list.push(...stages);
  if (env.JOBPILOT_FIRECRAWL_API_KEY?.trim()) list.push('**Reading job pages:** Firecrawl. Only when you paste a job link that JobPilot cannot read itself: receives that link, not your details.');
  if (env.JOBPILOT_OWN_AI_KEYS === 'true') {
    list.push(`**Your own AI provider:** only if you add your own AI key under Account: the provider you chose (such as OpenAI, Google or Groq), under your own account and its terms. ${AI_USE} When a form has no obvious next button, it also receives the form's button texts, headings and questions, with your details blanked out. Your key is stored encrypted and used only for your requests.`);
  }
  if (env.SMTP_HOST?.trim()) list.push(`**Email:** the mail service at ${env.SMTP_HOST.trim()}. Receives your email address and the account emails we send you (verification, password reset).`);
  else if (env.EMAIL_DELIVERY_URL?.trim()) list.push('**Email:** the email delivery service configured by the operator. Receives your email address and the account emails we send you.');
  if (env.GOOGLE_OAUTH_CLIENT_ID?.trim()) list.push('**Sign in with Google:** Google. Only if you choose it: Google tells us your email address and that it is verified. We keep no Google tokens.');
  if (env.PAYSTACK_SECRET_KEY?.trim()) list.push('**Payments:** Paystack. Only if you subscribe: Paystack processes your card or bank payment. We keep the customer and subscription references it gives us, never card numbers.');
  if (env.JOBPILOT_TELEGRAM_BOT_TOKEN?.trim()) list.push('**Telegram bot:** Telegram. Only if you link a Telegram chat: Telegram carries the job links you send and our replies, including the list of filled fields and, unless you turn screenshots off, a picture of the filled form with your details. We keep only the chat id; Telegram\'s own privacy policy covers what it stores.');
  const search = env.JOBPILOT_SEARCH_PROVIDER?.trim().toLowerCase();
  if (search === 'tavily' || search === 'brave') list.push(`**Web search for warm intros:** ${search === 'tavily' ? 'Tavily' : 'Brave Search'}. Only when you ask: receives a search for a company's hiring contact (the company name and role), not your details.`);
  else if (search === 'searxng') list.push('**Web search for warm intros:** a search service run by the operator. Only when you ask; receives the company name and role, not your details.');
  if (env.SENTRY_DSN?.trim()) {
    let host = 'the error-reporting service';
    try { host = new URL(env.SENTRY_DSN).host.replace(/^[^.]*@/, ''); } catch { /* generic */ }
    list.push(`**Error reports:** ${host}. When something breaks, receives the type of error and where in the code it happened. No request data, account details or error messages${env.JOBPILOT_ERROR_REPORTS_INCLUDE_MESSAGES === 'true' ? ' (messages are included on this server, which may contain personal data)' : ''}.`);
  }
  if (env.JOBPILOT_POSTHOG_KEY?.trim()) {
    let host = 'PostHog';
    try { host = `PostHog (${new URL(env.JOBPILOT_POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com').host})`; } catch { /* generic */ }
    list.push(`**Screen recordings:** ${host}. Only if you allow them on the banner: a recording of page layout, clicks, scrolling and page addresses, with all text and everything you type hidden in your browser before it is sent, and your browser's approximate location derived from its IP address. Not linked to your account or email. See [Screen recordings](#screen-recordings).`);
  }
  list.push('**Encrypted backups:** the storage service the operator chose (for example Cloudflare R2). Receives encrypted copies of the database and CV files; it cannot read them without a key that only the operator holds.');
  list.push('**Employers and job sites:** only when you fill or submit an application. The details you choose to put in the form go to that employer\'s application system, under their privacy policy.');
  return list;
}

export interface LegalPage { title: string; html: string; version: string }

const content = (name: 'privacy' | 'terms') => readFileSync(new URL(`../content/${name}.md`, import.meta.url), 'utf8');

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
    if (!(key in values)) throw new Error(`Unknown placeholder ${match} in legal content.`);
    return values[key];
  });
}

export function renderLegal(name: 'privacy' | 'terms', env: Record<string, string | undefined> = process.env): LegalPage {
  const operator = readOperator(env);
  const chatDays = env.JOBPILOT_SEARCH_CHAT_RETENTION_DAYS?.trim() || '30';
  const months = env.BACKUP_KEEP_MONTHLY?.trim() || '6';
  const values: Record<string, string> = {
    operator: operator.name,
    email: operator.email,
    contact: operator.complete ? `[${operator.email}](mailto:${operator.email})` : operator.email,
    address: operator.address ? ` Postal address: ${operator.address}.` : '',
    dpo: operator.dpoEmail ? `Our Data Protection Officer can be reached at [${operator.dpoEmail}](mailto:${operator.dpoEmail}).` : 'You can reach whoever handles data protection for us at the same address.',
    jurisdiction: operator.jurisdiction,
    effective: EFFECTIVE,
    version: LEGAL_VERSION,
    chatDays,
    backupMonths: months,
    processors: processorsFromEnv(env).map((line) => `- ${line}`).join('\n'),
    // Session replay (docs/operations/session-replay.md): the documents describe it only when it is switched on.
    trackers: env.JOBPILOT_POSTHOG_KEY?.trim()
      ? "We don't sell your data or use it for advertising, and there are no advertising trackers. Anonymous screen recordings are made only if you allow them (see Screen recordings)."
      : "We don't sell your data or use it for advertising, and there are no advertising or analytics trackers.",
    cookies: env.JOBPILOT_POSTHOG_KEY?.trim()
      ? "There are no analytics or advertising cookies. If you allow screen recordings, PostHog keeps a random recording identifier in your browser's local storage (not a cookie); choosing *No thanks* in the footer's *Screen recordings* control stops recording and clears it."
      : 'There are no analytics or advertising cookies, so there is nothing to opt out of.',
    replaySection: env.JOBPILOT_POSTHOG_KEY?.trim()
      ? '## Screen recordings\n\nIf you choose *Allow recordings*, PostHog records how you use JobPilot\'s pages so we can find confusing screens and bugs. In your browser, before anything is sent, every piece of text and everything you type is replaced with asterisks, so your CV, answers, email address and job details are never recorded. What is recorded: the layout of each page, where you click and scroll, and the page address. Recordings are not linked to your account or email, and administration pages are never recorded. Our lawful basis is your consent; you can withdraw it at any time from *Screen recordings* in the page footer, and nothing is recorded until you agree. Recordings are kept for the period set in our PostHog project and then deleted.\n'
      : '',
    // These two follow the server's autopilot switches (packages/browser-prefill/src/autopilot.ts), so the
    // documents never promise less automation than the server actually does.
    sensitiveFill: env.JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS === 'true' && env.JOBPILOT_DATA_ENCRYPTION_KEY
      ? 'On this server, sensitive and equal-opportunity questions can be filled with answers you have saved yourself for that purpose; if you have not saved one, JobPilot stops and you answer it on the form.'
      : 'JobPilot never fills these or equal-opportunity questions for you; you answer them yourself on each form.',
    submitRule: env.JOBPILOT_AUTOPILOT_SUBMIT === 'true'
      ? 'On this server, submission is switched on for some application sites: JobPilot submits only after every required field is filled and checked, either when you approve the filled form or, if you choose Autonomous mode, on its own, and it confirms each submission; everywhere else, filling stops before the submit button.'
        + (env.JOBPILOT_AUTOPILOT_SUBMIT_AI_ANSWERS === 'true' ? ' In Autonomous mode, answers JobPilot drafted from your confirmed facts may be sent without you reading them first.' : '')
      : "We don't submit applications for you: filling a form always stops before the submit button, and you submit it yourself.",
  };
  const markdown = fill(content(name), values);
  const notice = operator.complete ? '' : '<p class="notice" role="note">The operator of this JobPilot has not yet filled in their name and contact address (JOBPILOT_OPERATOR_NAME, JOBPILOT_PRIVACY_EMAIL).</p>\n';
  return { title: name === 'privacy' ? 'Privacy policy' : 'Terms of use', html: notice + renderMarkdown(markdown), version: LEGAL_VERSION };
}
