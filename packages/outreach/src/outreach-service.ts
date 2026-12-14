/**
 * Warm intro service (docs/features/warm-intro.md): contacts and a draft message for one application.
 * JobPilot never sends anything: the user copies the message or opens it in their own email app.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { aiFor, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import type { ScoringProfile } from '../../scoring/src/scoring.ts';
import {
  buildOutreachRequest, findContactsInText, findContactsWithModel, mergeContacts, parseOutreach, templateDraft,
  type ContactCandidate, type ContactSource, type OutreachJob,
} from './contacts.ts';
import { contactQueries, type WebSearch } from './search.ts';

export interface StoredContact { id: string; name: string | null; title: string | null; email: string | null; source: ContactSource | 'USER'; sourceUrl: string | null; evidence: string; createdAt: string }
export interface OutreachDraft { body: string; method: 'AI' | 'TEMPLATE' | 'EDITED'; contactId: string | null; updatedAt: string }

export class OutreachError extends Error {
  readonly code: 'NOT_FOUND' | 'VALIDATION' | 'UNAVAILABLE' | 'BLOCKED';
  constructor(code: OutreachError['code'], message: string) { super(message); this.code = code; this.name = 'OutreachError'; }
}

/** Sites whose terms forbid automated reading, or that are personal social accounts: never fetched as a source page. */
const BLOCKED_PAGE_HOSTS = /(^|\.)(linkedin\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|tiktok\.com|threads\.net|indeed\.com|glassdoor\.[a-z.]+)$/i;

export interface OutreachDeps {
  /** The application's job (title, company, description, link); null when it is not the user's session. */
  sessionJob(userId: string, tenantId: string, sessionId: string): Promise<(OutreachJob & { url: string }) | null>;
  profile(userId: string, tenantId: string): Promise<ScoringProfile>;
  /** Fetches a public HTTPS page as text (SSRF-safe); throws for private or unreachable addresses. */
  fetchPageText(url: string): Promise<{ finalUrl: string; text: string }>;
  generation: GeneratorConfig | null;
  search: WebSearch | null;
  now?: () => Date;
}

export class OutreachService {
  private readonly database: DatabasePort;
  private readonly deps: OutreachDeps;

  constructor(database: DatabasePort, deps: OutreachDeps) {
    this.database = database;
    this.deps = deps;
  }

  get searchAvailable(): boolean { return Boolean(this.deps.search); }
  private now(): string { return (this.deps.now ? this.deps.now() : new Date()).toISOString(); }

  private async job(userId: string, tenantId: string, sessionId: string) {
    const job = await this.deps.sessionJob(userId, tenantId, sessionId);
    if (!job) throw new OutreachError('NOT_FOUND', 'Application not found, or its job page has not been read yet.');
    return job;
  }

  /**
   * Everything the warm-intro panel shows. Someone else's application is NOT_FOUND, like every other
   * application route: an empty 200 would still confirm the application exists.
   */
  async view(userId: string, tenantId: string, sessionId: string): Promise<{ contacts: StoredContact[]; draft: Awaited<ReturnType<OutreachService['draft']>> }> {
    const owned = await this.database.queryOne('SELECT 1 AS ok FROM instant_apply_sessions WHERE id = $1 AND user_id = $2 AND tenant_id = $3', [sessionId, userId, tenantId]);
    if (!owned) throw new OutreachError('NOT_FOUND', 'Application not found.');
    const [contacts, draft] = await Promise.all([this.contacts(userId, tenantId, sessionId), this.draft(userId, tenantId, sessionId)]);
    return { contacts, draft };
  }

  async contacts(userId: string, tenantId: string, sessionId: string): Promise<StoredContact[]> {
    return this.database.query<StoredContact>(`SELECT id, name, title, email, source, source_url AS "sourceUrl", evidence, created_at AS "createdAt"
      FROM outreach_contacts WHERE session_id = $1 AND user_id = $2 AND tenant_id = $3 ORDER BY created_at ASC`, [sessionId, userId, tenantId]);
  }

  /** Reads text with rules, then (if a model is configured) with the model, keeping only verified people. */
  private async read(text: string, job: OutreachJob, source: ContactSource, sourceUrl: string | null, forUser: string): Promise<ContactCandidate[]> {
    const rules = findContactsInText(text, source, sourceUrl);
    const ai = await aiFor(this.deps.generation, forUser);
    if (!ai || await ai.budget.consume({ purpose: 'CONTACTS', userId: forUser }) !== 'OK') return rules;
    const model = await findContactsWithModel(ai.generator, ai.timeoutMs, text, job, source, sourceUrl).catch(() => []);
    return mergeContacts(rules, model);
  }

  private async save(userId: string, tenantId: string, sessionId: string, found: ContactCandidate[]): Promise<StoredContact[]> {
    const existing = await this.contacts(userId, tenantId, sessionId);
    const known = new Set(existing.flatMap((contact) => [contact.name?.toLowerCase(), contact.email].filter(Boolean)));
    const added: StoredContact[] = [];
    for (const candidate of found) {
      if ((candidate.name && known.has(candidate.name.toLowerCase())) || (candidate.email && known.has(candidate.email))) continue;
      if (existing.length + added.length >= 15) break;
      const row = { id: randomUUID(), ...candidate, createdAt: this.now() };
      await this.database.execute(`INSERT INTO outreach_contacts (id, session_id, user_id, tenant_id, name, title, email, source, source_url, evidence, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [row.id, sessionId, userId, tenantId, row.name, row.title, row.email, row.source, row.sourceUrl, row.evidence.slice(0, 300), row.createdAt]);
      known.add(candidate.name?.toLowerCase() ?? candidate.email!);
      added.push(row);
    }
    return added;
  }

  /** 1. The job posting itself. */
  async fromPosting(userId: string, tenantId: string, sessionId: string): Promise<StoredContact[]> {
    const job = await this.job(userId, tenantId, sessionId);
    const text = [job.title, job.company, job.description].filter(Boolean).join('\n');
    return this.save(userId, tenantId, sessionId, await this.read(text, job, 'POSTING', job.url, userId));
  }

  /** 2. A page the user chose (public HTTPS URL), or text they pasted. */
  async fromPage(userId: string, tenantId: string, sessionId: string, input: { url?: unknown; text?: unknown }): Promise<StoredContact[]> {
    const job = await this.job(userId, tenantId, sessionId);
    if (typeof input.text === 'string' && input.text.trim()) {
      if (input.text.length > 20_000) throw new OutreachError('VALIDATION', 'Paste at most 20,000 characters.');
      return this.save(userId, tenantId, sessionId, await this.read(input.text, job, 'PAGE', null, userId));
    }
    if (typeof input.url !== 'string') throw new OutreachError('VALIDATION', 'Give a page link or paste some text.');
    let host: string;
    try { const url = new URL(input.url); if (url.protocol !== 'https:') throw new Error(); host = url.hostname; }
    catch { throw new OutreachError('VALIDATION', 'Give a public https:// link.'); }
    if (BLOCKED_PAGE_HOSTS.test(host)) {
      throw new OutreachError('BLOCKED', 'JobPilot does not read LinkedIn, social media or job-board pages. Copy the text you need and paste it instead.');
    }
    let page: { finalUrl: string; text: string };
    try { page = await this.deps.fetchPageText(input.url); }
    catch { throw new OutreachError('UNAVAILABLE', 'That page could not be read. It must be public and reachable over HTTPS.'); }
    if (BLOCKED_PAGE_HOSTS.test(new URL(page.finalUrl).hostname)) throw new OutreachError('BLOCKED', 'That link redirected to a site JobPilot does not read.');
    return this.save(userId, tenantId, sessionId, await this.read(page.text, job, 'PAGE', page.finalUrl, userId));
  }

  /**
   * 3. Web search: result titles and snippets only (pages are never opened). A result must mention the company,
   * and search contributes names and titles only; emails come from the posting or a page the user chose.
   */
  async fromSearch(userId: string, tenantId: string, sessionId: string): Promise<StoredContact[]> {
    const search = this.deps.search;
    if (!search) throw new OutreachError('UNAVAILABLE', 'Web search is not set up on this server (JOBPILOT_SEARCH_PROVIDER).');
    const job = await this.job(userId, tenantId, sessionId);
    const company = (job.company ?? '').toLowerCase();
    if (!company) throw new OutreachError('VALIDATION', 'The posting does not name the company, so there is nothing to search for.');
    const found: ContactCandidate[] = [];
    for (const query of contactQueries(job)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      let results;
      try { results = await search.search(query, controller.signal); }
      catch { throw new OutreachError('UNAVAILABLE', 'The web search did not answer. Try again later.'); }
      finally { clearTimeout(timer); }
      for (const result of results) {
        const text = `${result.title}. ${result.snippet}`;
        if (!text.toLowerCase().includes(company)) continue; // same name at another company: not this person
        const people = (await this.read(text, job, 'SEARCH', result.url, userId)).filter((person) => person.name).map((person) => ({ ...person, email: null }));
        found.push(...people, ...fromResultTitle(result.title, result.url, company));
      }
    }
    return this.save(userId, tenantId, sessionId, mergeContacts(found));
  }

  /** The user adds someone they found themselves (e.g. from LinkedIn in their own browser). */
  async addManual(userId: string, tenantId: string, sessionId: string, input: { name?: unknown; title?: unknown; email?: unknown }): Promise<StoredContact[]> {
    await this.job(userId, tenantId, sessionId);
    const text = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
    const name = text(input.name, 120);
    const email = text(input.email, 254);
    if (!name && !email) throw new OutreachError('VALIDATION', 'Give a name or an email.');
    if (email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,24}$/i.test(email)) throw new OutreachError('VALIDATION', 'That email does not look right.');
    const row = { id: randomUUID(), name, title: text(input.title, 120), email: email?.toLowerCase() ?? null, source: 'USER' as const, sourceUrl: null, evidence: 'Added by you', createdAt: this.now() };
    await this.database.execute(`INSERT INTO outreach_contacts (id, session_id, user_id, tenant_id, name, title, email, source, source_url, evidence, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'USER', NULL, $8, $9)`, [row.id, sessionId, userId, tenantId, row.name, row.title, row.email, row.evidence, row.createdAt]);
    return [row];
  }

  async removeContact(userId: string, tenantId: string, sessionId: string, contactId: string): Promise<void> {
    const result = await this.database.execute('DELETE FROM outreach_contacts WHERE id = $1 AND session_id = $2 AND user_id = $3 AND tenant_id = $4', [contactId, sessionId, userId, tenantId]);
    if (!result.changes) throw new OutreachError('NOT_FOUND', 'Contact not found.');
  }

  async draft(userId: string, tenantId: string, sessionId: string): Promise<OutreachDraft | null> {
    return await this.database.queryOne<OutreachDraft>(`SELECT body, method, contact_id AS "contactId", updated_at AS "updatedAt" FROM outreach_drafts
      WHERE session_id = $1 AND user_id = $2 AND tenant_id = $3`, [sessionId, userId, tenantId]) ?? null;
  }

  /** Writes a draft to the chosen contact (or "[name]"), with the model when available, else the template. */
  async writeDraft(userId: string, tenantId: string, sessionId: string, contactId: string | null): Promise<OutreachDraft> {
    const job = await this.job(userId, tenantId, sessionId);
    const contact = contactId ? (await this.contacts(userId, tenantId, sessionId)).find((item) => item.id === contactId) ?? null : null;
    if (contactId && !contact) throw new OutreachError('NOT_FOUND', 'Contact not found.');
    const profile = await this.deps.profile(userId, tenantId);
    let body = templateDraft(profile, job, contact);
    let method: OutreachDraft['method'] = 'TEMPLATE';
    const ai = await aiFor(this.deps.generation, userId);
    if (ai && await ai.budget.consume({ purpose: 'OUTREACH', userId }) === 'OK') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ai.timeoutMs);
      try { body = parseOutreach((await ai.generator.generate(buildOutreachRequest(profile, job, contact), controller.signal)).text, contact); method = 'AI'; }
      catch { /* the template stands */ }
      finally { clearTimeout(timer); }
    }
    return this.store(userId, tenantId, sessionId, contact?.id ?? null, body, method);
  }

  async saveDraft(userId: string, tenantId: string, sessionId: string, body: unknown): Promise<OutreachDraft> {
    await this.job(userId, tenantId, sessionId);
    if (typeof body !== 'string' || !body.trim() || body.length > 3000) throw new OutreachError('VALIDATION', 'The message must be 1 to 3,000 characters.');
    const current = await this.draft(userId, tenantId, sessionId);
    return this.store(userId, tenantId, sessionId, current?.contactId ?? null, body.trim(), 'EDITED');
  }

  private async store(userId: string, tenantId: string, sessionId: string, contactId: string | null, body: string, method: OutreachDraft['method']): Promise<OutreachDraft> {
    const updatedAt = this.now();
    await this.database.execute(`INSERT INTO outreach_drafts (session_id, user_id, tenant_id, contact_id, body, method, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (session_id) DO UPDATE SET contact_id = excluded.contact_id, body = excluded.body, method = excluded.method, updated_at = excluded.updated_at`,
      [sessionId, userId, tenantId, contactId, body, method, updatedAt]);
    return { body, method, contactId, updatedAt };
  }
}

/**
 * Search result titles often read "Ada Obi - Head of Engineering - Acme | LinkedIn". Only the title the search engine
 * shows is used (the page is not opened), and only when the company appears in it.
 */
export function fromResultTitle(title: string, url: string, company: string): ContactCandidate[] {
  const match = title.match(/^([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){1,2})\s*[-–|]\s*([^|–-]{3,80}?)\s*(?:[-–|@]|\bat\b)\s*([^|–-]{2,80})/);
  if (!match || !match[3].toLowerCase().includes(company)) return [];
  if (!/head|director|manager|founder|ceo|cto|coo|cpo|vp|vice president|chief|lead|recruit|talent/i.test(match[2])) return [];
  return [{ name: match[1].trim(), title: match[2].trim().slice(0, 120), email: null, source: 'SEARCH', sourceUrl: url, evidence: title.slice(0, 200) }];
}
