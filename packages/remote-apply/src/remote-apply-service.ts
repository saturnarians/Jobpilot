/**
 * Remote apply (docs/features/remote-apply.md): the user sends a job link from a chat app (Telegram) or an AI client
 * (MCP), JobPilot reads the job, fills a server-side copy of the public form, and sends the review back to the same
 * place. Submitting needs the user's explicit approval of that review (ADR-0003), and every gate of the prefill service
 * still applies: operator flags, per-portal lists, execution mode, a matching fill, no verification checks.
 *
 * Channel-agnostic on purpose: Telegram and MCP use the same states, the same approval and the same limits. Channels
 * only render what `view()` returns and call `approve()` / `skip()`.
 *
 * Each request row is its own work item (ADR-0002); `advance()` moves rows forward and is safe to run in several
 * processes because every transition is a conditional UPDATE on the expected state.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { InstantApplyService, InstantApplySession } from '../../instant-apply/src/instant-apply-service.ts';
import { InstantApplyError } from '../../instant-apply/src/instant-apply-service.ts';
import type { CandidateProfileService } from '../../candidate-profiles/src/candidate-profile-service.ts';
import { PrefillError, type PrefillRehearsalService, type RehearsalRecord } from '../../browser-prefill/src/prefill-service.ts';
import type { PrefillAdapterId } from '../../browser-prefill/src/prefill-rehearsal.ts';
import { BillingError, type BillingService } from '../../billing/src/billing-service.ts';
import { findApplyEmail, gmailComposeUrl, mailtoUrl } from './email-apply.ts';

export const REMOTE_CHANNELS = ['telegram', 'mcp'] as const;
export type RemoteChannel = typeof REMOTE_CHANNELS[number];
export type RemoteApplyState = 'RECEIVED' | 'EXTRACTING' | 'FILLING' | 'REVIEW' | 'SUBMITTING' | 'SUBMITTED' | 'SUBMISSION_UNKNOWN'
  | 'NEEDS_YOU' | 'EMAIL_APPLY' | 'SKIPPED' | 'FAILED';
/** States the worker moves forward on its own. */
const WORKING: readonly RemoteApplyState[] = ['RECEIVED', 'EXTRACTING', 'FILLING', 'SUBMITTING'];
/** States the user is told about (RECEIVED is acknowledged by the channel when the link arrives). */
export const NOTIFY_STATES: readonly RemoteApplyState[] = ['REVIEW', 'SUBMITTED', 'SUBMISSION_UNKNOWN', 'NEEDS_YOU', 'EMAIL_APPLY', 'FAILED'];
const FINISHED: readonly RemoteApplyState[] = ['SUBMITTED', 'SUBMISSION_UNKNOWN', 'NEEDS_YOU', 'EMAIL_APPLY', 'SKIPPED', 'FAILED'];

/** A job page or fill that takes longer than this has stalled; it is closed so it is not polled forever. */
const STALL_MS = 2 * 60 * 60_000;
const MAX_URL_LENGTH = 2048;
/** Per user, per rolling hour, across channels. Each request can open a browser, so this protects the server and the user's plan. */
export const REMOTE_REQUESTS_PER_HOUR = 20;

export class RemoteApplyError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'RATE_LIMITED' | 'DISABLED';
  constructor(message: string, code: RemoteApplyError['code']) { super(message); this.code = code; this.name = 'RemoteApplyError'; }
}

export interface RemoteApplyRequest {
  id: string; channel: RemoteChannel; chatId: string | null; sourceUrl: string; sessionId: string | null;
  rehearsalId: string | null; submitRehearsalId: string | null; state: RemoteApplyState; message: string | null;
  applyEmail: string | null; createdAt: string; updatedAt: string; completedAt: string | null;
}
type Row = RemoteApplyRequest & { userId: string; tenantId: string; notifiedState: string | null };
const COLUMNS = `id,user_id AS "userId",tenant_id AS "tenantId",channel,chat_id AS "chatId",source_url AS "sourceUrl",session_id AS "sessionId",
  rehearsal_id AS "rehearsalId",submit_rehearsal_id AS "submitRehearsalId",state,message,apply_email AS "applyEmail",notified_state AS "notifiedState",
  created_at AS "createdAt",updated_at AS "updatedAt",completed_at AS "completedAt"`;
const publicRequest = ({ userId: _u, tenantId: _t, notifiedState: _n, ...request }: Row): RemoteApplyRequest => request;

/** What a channel shows for one request. Field labels only: values never leave JobPilot except in the screenshot. */
export interface RemoteApplyView extends RemoteApplyRequest {
  job: { title: string; company: string } | null;
  formUrl: string | null;
  adapterId: PrefillAdapterId | null;
  fill: { filled: number; verified: number; needsYou: string[]; aiDrafted: number; total: number } | null;
  hasScreenshot: boolean;
  /** True when tapping Submit can work: a complete fill, a portal enabled for submit, and a mode that allows approvals. */
  canApprove: boolean;
  /** Why canApprove is false while the request is in REVIEW (shown instead of the Submit button). */
  approveBlockedReason: string | null;
  email: { to: string; subject: string; body: string; gmailUrl: string; mailtoUrl: string } | null;
  /** Answers JobPilot wrote with AI for open questions on the form; the user reads them before approving. */
  aiAnswers: Array<{ question: string; answer: string }>;
}

export interface RemoteApplyDependencies {
  instantApply: Pick<InstantApplyService, 'createIntake' | 'getSession'>;
  candidateProfiles: Pick<CandidateProfileService, 'getSessionProfile' | 'list' | 'selectForSession'>;
  prefill: Pick<PrefillRehearsalService, 'request' | 'get' | 'screenshot' | 'byIdempotencyKey'>;
  billing: Pick<BillingService, 'assertWithinLimit'>;
  /** Operator switch for submitting on this portal (autopilot submit flag and adapter list). */
  submitEnabledFor: (adapterId: PrefillAdapterId) => boolean;
  /** The user's execution mode allows approved submits (not MANUAL). */
  userAllowsApprovedSubmit: (userId: string, tenantId: string) => Promise<boolean>;
  /**
   * AI-drafted answers saved during a fill (SCREENING_ANSWERS materials, docs/features/ai-form-fill.md). Optional: without
   * it, a fill with AI answers is never approvable here. The review shows these answers; approving the fill approves
   * them, so the submit run fills the same text from the approved answers instead of drafting again.
   */
  drafts?: {
    forRun(userId: string, tenantId: string, sessionId: string, run: { createdAt: string; completedAt: string | null }): Promise<Array<{ id: string; answers: Array<{ question: string; answer: string }> }>>;
    approve(userId: string, tenantId: string, ids: string[]): Promise<void>;
  };
  /** Unexpected errors while advancing (for the error reporter); never contains URLs or field values from here. */
  onError?: (error: unknown) => void;
  /**
   * Records the job board behind a new link so it can become a source for everyone (docs/features/job-sources.md).
   * Must never throw: suggesting is best effort and never fails the user's request.
   */
  suggestSource?: (sourceUrl: string) => Promise<void>;
  now?: () => Date;
}

export class RemoteApplyService {
  private readonly database: DatabasePort;
  private readonly deps: RemoteApplyDependencies;
  constructor(database: DatabasePort, deps: RemoteApplyDependencies) { this.database = database; this.deps = deps; }
  private now(): Date { return this.deps.now?.() ?? new Date(); }

  /**
   * Records a job link. The worker does the rest. Sending the link is the user's request to fill (never submit) that
   * form; the channel tells the user this when they link it (docs/features/remote-apply.md §Consent).
   */
  async create(userId: string, tenantId: string, input: { channel: RemoteChannel; chatId?: string | null; url: unknown }): Promise<{ request: RemoteApplyRequest; created: boolean }> {
    if (!REMOTE_CHANNELS.includes(input.channel)) throw new RemoteApplyError('Unknown channel.', 'VALIDATION');
    const sourceUrl = normalizeJobUrl(input.url);
    const chatId = input.chatId ?? null;
    if (input.channel === 'telegram' && !chatId) throw new RemoteApplyError('A Telegram request needs its chat.', 'VALIDATION');
    const now = this.now();
    const nowIso = now.toISOString();
    const result = await this.database.transaction(async (tx) => {
      // The same link while an earlier request for it is still open: answer with that one instead of filling twice.
      const open = await tx.queryOne<Row>(`SELECT ${COLUMNS} FROM remote_apply_requests WHERE user_id=$1 AND tenant_id=$2 AND source_url=$3
        AND state IN ('RECEIVED','EXTRACTING','FILLING','REVIEW','SUBMITTING') ORDER BY created_at DESC LIMIT 1`, [userId, tenantId, sourceUrl]);
      if (open) return { request: publicRequest(open), created: false };
      const recent = await tx.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM remote_apply_requests WHERE user_id=$1 AND tenant_id=$2 AND created_at>$3`,
        [userId, tenantId, new Date(now.getTime() - 60 * 60_000).toISOString()]);
      if (Number(recent?.count ?? 0) >= REMOTE_REQUESTS_PER_HOUR) {
        throw new RemoteApplyError(`You can send up to ${REMOTE_REQUESTS_PER_HOUR} job links an hour. Try again later.`, 'RATE_LIMITED');
      }
      const id = randomUUID();
      await tx.execute(`INSERT INTO remote_apply_requests(id,user_id,tenant_id,channel,chat_id,source_url,state,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,'RECEIVED',$7,$7)`, [id, userId, tenantId, input.channel, chatId, sourceUrl, nowIso]);
      const row = await tx.queryOne<Row>(`SELECT ${COLUMNS} FROM remote_apply_requests WHERE id=$1`, [id]);
      return { request: publicRequest(row!), created: true };
    });
    // After the transaction: the suggestion writes in its own one.
    if (result.created) await this.deps.suggestSource?.(sourceUrl);
    return result;
  }

  async get(userId: string, tenantId: string, id: string): Promise<RemoteApplyRequest | null> {
    const row = await this.row(userId, tenantId, id);
    return row ? publicRequest(row) : null;
  }

  async list(userId: string, tenantId: string, limit = 10, sessionId: string | null = null): Promise<RemoteApplyRequest[]> {
    const rows = await this.database.query<Row>(`SELECT ${COLUMNS} FROM remote_apply_requests WHERE user_id=$1 AND tenant_id=$2 ${sessionId ? 'AND session_id=$4' : ''} ORDER BY created_at DESC LIMIT $3`,
      [userId, tenantId, Math.max(1, Math.min(50, Math.trunc(limit) || 10)), ...(sessionId ? [sessionId] : [])]);
    return rows.map(publicRequest);
  }

  /** Everything a channel needs to render one request. */
  async view(userId: string, tenantId: string, id: string): Promise<RemoteApplyView | null> {
    const row = await this.row(userId, tenantId, id);
    if (!row) return null;
    const session = row.sessionId ? await this.deps.instantApply.getSession(row.sessionId, userId, tenantId) : null;
    const job = session?.job ? { title: session.job.title || 'Untitled role', company: session.job.company || 'the company' } : null;
    const runId = row.submitRehearsalId ?? row.rehearsalId;
    const run = runId ? await this.deps.prefill.get(userId, tenantId, runId) : null;
    // The review is always the user's own reviewed fill, even while a submit run is working.
    const reviewed = row.rehearsalId ? (row.rehearsalId === runId ? run : await this.deps.prefill.get(userId, tenantId, row.rehearsalId)) : null;
    let canApprove = false;
    let approveBlockedReason: string | null = null;
    const drafts = reviewed && row.sessionId ? await this.draftsFor(userId, tenantId, row.sessionId, reviewed) : [];
    if (row.state === 'REVIEW' && reviewed) {
      const blocked = await this.approvalBlocker(userId, tenantId, reviewed, drafts);
      canApprove = blocked === null;
      approveBlockedReason = blocked;
    }
    const email = row.state === 'EMAIL_APPLY' && row.applyEmail && job ? emailDraft(row.applyEmail, job) : null;
    return {
      ...publicRequest(row), job, formUrl: run?.formUrl ?? null, adapterId: run?.adapterId ?? null,
      fill: run ? summarizeFill(run) : null, hasScreenshot: Boolean(run?.hasScreenshot), canApprove, approveBlockedReason, email,
      aiAnswers: drafts.flatMap((draft) => draft.answers),
    };
  }

  /** PNG of the newest fill for this request (the submit run's once it exists), owner-scoped. */
  async screenshot(userId: string, tenantId: string, id: string): Promise<Buffer | null> {
    const row = await this.row(userId, tenantId, id);
    const runId = row?.submitRehearsalId ?? row?.rehearsalId;
    if (!row?.sessionId || !runId) return null;
    return this.deps.prefill.screenshot(userId, tenantId, row.sessionId, runId);
  }

  /**
   * The user approved the reviewed fill. Queues a SUBMIT run that re-fills the form and clicks only if the fill matches
   * what was reviewed. A second tap, or a tap on an old card, finds the request no longer in REVIEW and is refused.
   */
  async approve(userId: string, tenantId: string, id: string): Promise<RemoteApplyRequest> {
    const row = await this.row(userId, tenantId, id);
    if (!row) throw new RemoteApplyError('Application not found.', 'NOT_FOUND');
    if (row.state !== 'REVIEW' || !row.rehearsalId || !row.sessionId) throw new RemoteApplyError(stateRefusal(row.state), 'CONFLICT');
    const reviewed = await this.deps.prefill.get(userId, tenantId, row.rehearsalId);
    if (!reviewed) throw new RemoteApplyError('The reviewed fill is gone. Send the link again.', 'CONFLICT');
    const drafts = await this.draftsFor(userId, tenantId, row.sessionId, reviewed);
    const blocked = await this.approvalBlocker(userId, tenantId, reviewed, drafts);
    if (blocked) throw new RemoteApplyError(blocked, 'DISABLED');
    // Claim the transition first, so two taps cannot both queue a submit.
    if (!await this.transition(row.id, 'REVIEW', 'SUBMITTING', { message: 'Submitting. JobPilot fills the form again and submits only if it matches what you reviewed.' })) {
      throw new RemoteApplyError('This application is already being handled.', 'CONFLICT');
    }
    try {
      // The user read the AI answers in the review: approving the fill approves them, so the submit run fills that text.
      if (drafts.length) await this.deps.drafts!.approve(userId, tenantId, drafts.map((draft) => draft.id));
      const { record } = await this.deps.prefill.request({ userId, tenantId, sessionId: row.sessionId, sourceUrl: row.sourceUrl, formUrl: reviewed.formUrl,
        idempotencyKey: `remote-submit:${row.id}`, consent: true, mode: 'SUBMIT', submitConsent: true, approvedFrom: reviewed.id });
      await this.database.execute('UPDATE remote_apply_requests SET submit_rehearsal_id=$1,updated_at=$2 WHERE id=$3', [record.id, this.now().toISOString(), row.id]);
    } catch (error) {
      // Nothing was queued: back to REVIEW so the user can still open the form and submit it themselves.
      await this.transition(row.id, 'SUBMITTING', 'REVIEW', { message: null });
      if (error instanceof PrefillError) throw new RemoteApplyError(error.message, error.code === 'NOT_FOUND' ? 'NOT_FOUND' : error.code === 'PREFILL_DISABLED' ? 'DISABLED' : 'CONFLICT');
      throw error;
    }
    return (await this.get(userId, tenantId, id))!;
  }

  /** The user does not want this one. Allowed until a submit starts. */
  async skip(userId: string, tenantId: string, id: string): Promise<RemoteApplyRequest> {
    const row = await this.row(userId, tenantId, id);
    if (!row) throw new RemoteApplyError('Application not found.', 'NOT_FOUND');
    if (['SUBMITTING', 'SUBMITTED', 'SUBMISSION_UNKNOWN', 'SKIPPED'].includes(row.state)) throw new RemoteApplyError(stateRefusal(row.state), 'CONFLICT');
    await this.transition(row.id, row.state, 'SKIPPED', { message: 'Skipped. Nothing was submitted.', finished: true, notified: 'SKIPPED' });
    return (await this.get(userId, tenantId, id))!;
  }

  /** Moves every working request one step. Returns how many changed state. */
  async advance(limit = 1000): Promise<number> {
    // High on purpose: waiting rows stay at the front of this list, so a low limit would let them block everyone behind.
    const rows = await this.database.query<Row>(`SELECT ${COLUMNS} FROM remote_apply_requests WHERE state IN ('RECEIVED','EXTRACTING','FILLING','SUBMITTING')
      ORDER BY updated_at LIMIT $1`, [limit]);
    let changed = 0;
    for (const row of rows) {
      try { if (await this.advanceOne(row)) changed += 1; }
      catch (error) {
        // One broken request must not stop the others. A submit in progress is left alone (its run decides the
        // outcome); anything else is closed with a generic message and reported.
        this.deps.onError?.(error);
        if (row.state !== 'SUBMITTING' && await this.transition(row.id, row.state, 'FAILED',
          { message: 'Something went wrong on JobPilot\'s side. Nothing was submitted. Send the link again.' })) changed += 1;
      }
    }
    return changed;
  }

  /** Requests whose current state the user has not been told about yet, for one channel. */
  async pendingNotifications(channel: RemoteChannel, limit = 20): Promise<Array<RemoteApplyRequest & { userId: string; tenantId: string }>> {
    const states = NOTIFY_STATES.map((_, index) => `$${index + 2}`).join(',');
    const rows = await this.database.query<Row>(`SELECT ${COLUMNS} FROM remote_apply_requests WHERE channel=$1 AND state IN (${states})
      AND (notified_state IS NULL OR notified_state<>state) ORDER BY updated_at LIMIT $${NOTIFY_STATES.length + 2}`, [channel, ...NOTIFY_STATES, limit]);
    return rows.map((row) => ({ ...publicRequest(row), userId: row.userId, tenantId: row.tenantId }));
  }

  async markNotified(id: string, state: RemoteApplyState): Promise<void> {
    await this.database.execute('UPDATE remote_apply_requests SET notified_state=$1 WHERE id=$2 AND state=$1', [state, id]);
  }

  // ---------------------------------------------------------------------------------------------------------------

  private async row(userId: string, tenantId: string, id: string): Promise<Row | null> {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
    return (await this.database.queryOne<Row>(`SELECT ${COLUMNS} FROM remote_apply_requests WHERE id=$1 AND user_id=$2 AND tenant_id=$3`, [id, userId, tenantId])) ?? null;
  }

  /** Conditional state change; false when another process already moved the row. */
  private async transition(id: string, from: RemoteApplyState, to: RemoteApplyState,
    extra: { message?: string | null; finished?: boolean; notified?: RemoteApplyState; set?: Record<string, string | null> } = {}): Promise<boolean> {
    const now = this.now().toISOString();
    const sets = ['state=$1', 'updated_at=$2'];
    const params: unknown[] = [to, now];
    if ('message' in extra) { params.push(extra.message ?? null); sets.push(`message=$${params.length}`); }
    if (extra.finished || FINISHED.includes(to)) sets.push('completed_at=$2');
    if (extra.notified) { params.push(extra.notified); sets.push(`notified_state=$${params.length}`); }
    for (const [column, value] of Object.entries(extra.set ?? {})) {
      if (!['session_id', 'rehearsal_id', 'apply_email'].includes(column)) throw new Error('Unexpected column.');
      params.push(value); sets.push(`${column}=$${params.length}`);
    }
    params.push(id, from);
    const result = await this.database.execute(`UPDATE remote_apply_requests SET ${sets.join(',')} WHERE id=$${params.length - 1} AND state=$${params.length}`, params);
    return result.changes > 0;
  }

  private async advanceOne(row: Row): Promise<boolean> {
    if (!WORKING.includes(row.state)) return false;
    // A submit run is never cut short: it may have clicked, so it must end in its own recorded outcome.
    if (row.state !== 'SUBMITTING' && this.now().getTime() - Date.parse(row.createdAt) > STALL_MS) {
      return this.transition(row.id, row.state, 'FAILED', { message: 'This took too long and was stopped. Nothing was submitted. Send the link again.' });
    }
    switch (row.state) {
      case 'RECEIVED': return this.startIntake(row);
      case 'EXTRACTING': return this.afterExtraction(row);
      case 'FILLING': return this.afterFill(row);
      case 'SUBMITTING': return this.afterSubmit(row);
      default: return false;
    }
  }

  private async startIntake(row: Row): Promise<boolean> {
    try {
      // Same idempotency key on every attempt: a crash after createIntake and before the UPDATE finds the same session.
      const { session } = await this.deps.instantApply.createIntake(row.userId, row.tenantId, row.sourceUrl, `remote:${row.id}`, '1');
      return this.transition(row.id, 'RECEIVED', 'EXTRACTING', { set: { session_id: session.id } });
    } catch (error) {
      if (!(error instanceof InstantApplyError)) throw error;
      return this.transition(row.id, 'RECEIVED', 'FAILED', { message: 'JobPilot cannot open this link. Send a public job posting or application form link (https).' });
    }
  }

  private async afterExtraction(row: Row): Promise<boolean> {
    if (!row.sessionId) return this.transition(row.id, 'EXTRACTING', 'FAILED', { message: 'The job page was removed. Send the link again.' });
    const session = await this.deps.instantApply.getSession(row.sessionId, row.userId, row.tenantId);
    if (session?.errorCode === 'NOT_A_JOB') {
      return this.transition(row.id, 'EXTRACTING', 'FAILED', { message: `${session.errorMessage} If it is a job, open it in JobPilot and choose "It is a job, use it anyway".` });
    }
    if (!session || session.status === 'FAILED' || session.status === 'CANCELLED') {
      return this.transition(row.id, 'EXTRACTING', 'FAILED', { message: 'JobPilot could not read this job page. Nothing was submitted.' });
    }
    if (session.status !== 'EXTRACTED') return false;

    const profileProblem = await this.ensureProfile(row, session);
    if (profileProblem) return this.transition(row.id, 'EXTRACTING', 'NEEDS_YOU', { message: profileProblem });
    try { await this.deps.billing.assertWithinLimit(row.userId, row.tenantId, 'rehearsal'); }
    catch (error) {
      if (error instanceof BillingError && error.code === 'PLAN_LIMIT') return this.transition(row.id, 'EXTRACTING', 'NEEDS_YOU', { message: error.message });
      throw error;
    }
    try {
      const { record } = await this.deps.prefill.request({ userId: row.userId, tenantId: row.tenantId, sessionId: session.id, sourceUrl: session.sourceUrl,
        formUrl: null, idempotencyKey: `remote-fill:${row.id}`, consent: true, mode: 'REHEARSAL' });
      return this.transition(row.id, 'EXTRACTING', 'FILLING', { set: { rehearsal_id: record.id }, message: null });
    } catch (error) {
      if (!(error instanceof PrefillError)) throw error;
      if (error.code === 'VALIDATION' || error.code === 'PREFILL_DISABLED') {
        // Not a form JobPilot fills here. Some postings ask for applications by email instead.
        const email = session.job ? findApplyEmail(session.job.description ?? '') : null;
        if (email) return this.transition(row.id, 'EXTRACTING', 'EMAIL_APPLY', { set: { apply_email: email },
          message: 'This job takes applications by email. Open the draft, attach your CV and send it yourself.' });
        return this.transition(row.id, 'EXTRACTING', 'NEEDS_YOU', { message: `${error.message} Open the posting and apply there: ${session.job?.finalUrl || session.sourceUrl}` });
      }
      return this.transition(row.id, 'EXTRACTING', 'NEEDS_YOU', { message: error.message });
    }
  }

  /** Uses the profile already picked for this job, or the user's only profile. Returns a message when the user must choose. */
  private async ensureProfile(row: Row, session: InstantApplySession): Promise<string | null> {
    if (await this.deps.candidateProfiles.getSessionProfile(row.userId, row.tenantId, session.id)) return null;
    const profiles = await this.deps.candidateProfiles.list(row.userId, row.tenantId) as Array<{ id: string }>;
    if (profiles.length !== 1) {
      return profiles.length
        ? 'You have more than one candidate profile. Open the job in JobPilot, pick the profile for it, then send the link again.'
        : 'Create a candidate profile in JobPilot first (your facts and CV), then send the link again.';
    }
    await this.deps.candidateProfiles.selectForSession(row.userId, row.tenantId, session.id, profiles[0]!.id);
    return null;
  }

  private async afterFill(row: Row): Promise<boolean> {
    const run = row.rehearsalId ? await this.deps.prefill.get(row.userId, row.tenantId, row.rehearsalId) : null;
    if (!run) return this.transition(row.id, 'FILLING', 'FAILED', { message: 'The form fill was removed. Send the link again.' });
    switch (run.status) {
      case 'QUEUED': case 'RUNNING': return false;
      case 'READY_FOR_REVIEW': return this.transition(row.id, 'FILLING', 'REVIEW', { message: run.reason });
      case 'NEEDS_USER_INPUT': case 'BLOCKED': return this.transition(row.id, 'FILLING', 'NEEDS_YOU', { message: run.reason });
      // A site's own Next button may have sent the form while JobPilot walked its pages: say so, never "nothing was sent".
      case 'SUBMISSION_UNKNOWN': return this.transition(row.id, 'FILLING', 'SUBMISSION_UNKNOWN', { message: run.reason });
      default: return this.transition(row.id, 'FILLING', 'FAILED', { message: run.reason ?? 'The form could not be filled. Nothing was submitted.' });
    }
  }

  private async afterSubmit(row: Row): Promise<boolean> {
    let submitRunId = row.submitRehearsalId;
    if (!submitRunId) {
      // approve() saves the run id right after queuing it. After a crash in between, the run may exist anyway: find it
      // by its idempotency key, because telling the user "nothing was submitted" while a submit is queued is the one
      // mistake this flow must never make.
      const queued = await this.deps.prefill.byIdempotencyKey(row.userId, row.tenantId, `remote-submit:${row.id}`);
      if (queued) {
        await this.database.execute('UPDATE remote_apply_requests SET submit_rehearsal_id=$1 WHERE id=$2 AND submit_rehearsal_id IS NULL', [queued.id, row.id]);
        submitRunId = queued.id;
      } else {
        if (this.now().getTime() - Date.parse(row.updatedAt) < 60_000) return false;
        return this.transition(row.id, 'SUBMITTING', 'NEEDS_YOU', { message: 'The submit did not start. Nothing was submitted. Open the form and submit it yourself.' });
      }
    }
    const run = await this.deps.prefill.get(row.userId, row.tenantId, submitRunId);
    if (!run) return this.transition(row.id, 'SUBMITTING', 'SUBMISSION_UNKNOWN', { message: 'The submit record is gone. Check your email or the portal before applying again.' });
    switch (run.status) {
      case 'QUEUED': case 'RUNNING': return false;
      case 'SUBMITTED': return this.transition(row.id, 'SUBMITTING', 'SUBMITTED', { message: run.reason });
      case 'SUBMISSION_UNKNOWN': return this.transition(row.id, 'SUBMITTING', 'SUBMISSION_UNKNOWN', { message: run.reason });
      // NEEDS_USER_INPUT and BLOCKED here always mean "Not submitted: …" (checked before any click).
      case 'FAILED': return this.transition(row.id, 'SUBMITTING', 'NEEDS_YOU', { message: 'The browser stopped before submitting. Nothing was submitted. Open the form and submit it yourself.' });
      default: return this.transition(row.id, 'SUBMITTING', 'NEEDS_YOU', { message: run.reason });
    }
  }

  private async draftsFor(userId: string, tenantId: string, sessionId: string, run: RehearsalRecord) {
    if (!this.deps.drafts || !run.fields.some((field) => field.draftedByAi && field.filled)) return [];
    return this.deps.drafts.forRun(userId, tenantId, sessionId, run);
  }

  /** Null when the reviewed fill can be approved; otherwise the reason, in the user's words. */
  private async approvalBlocker(userId: string, tenantId: string, reviewed: RehearsalRecord, drafts: Array<{ answers: unknown[] }> = []): Promise<string | null> {
    if (!reviewed.approvable) return 'Only a complete fill can be submitted for you. Open the form and finish it yourself.';
    if (!reviewed.hasScreenshot) return 'JobPilot has no picture of this fill to show you. Open the form and submit it yourself.';
    // AI answers can be approved here only when the review can show every one of them to the user.
    const aiFilled = reviewed.fields.filter((field) => field.draftedByAi && field.filled).length;
    if (aiFilled && drafts.reduce((count, draft) => count + draft.answers.length, 0) < aiFilled) {
      return 'Some answers were written by AI and cannot be shown here. Read them on the form and submit it yourself.';
    }
    // The operator switch covers sites without their own adapter too (generic-rehearsal in the submit list).
    if (!this.deps.submitEnabledFor(reviewed.adapterId)) return 'Submitting for you is turned off for this site. Open the form to submit.';
    if (!await this.deps.userAllowsApprovedSubmit(userId, tenantId)) return 'Your execution mode is Manual, so JobPilot never submits for you. Open the form to submit.';
    if (!reviewed.completedAt || this.now().getTime() - Date.parse(reviewed.completedAt) > 24 * 60 * 60_000) return 'This review is more than a day old. Send the link again for a fresh fill.';
    return null;
  }
}

/** Accepts one http(s) job link; returns its canonical text. */
export function normalizeJobUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_URL_LENGTH) throw new RemoteApplyError('Send one job link.', 'VALIDATION');
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new RemoteApplyError('That is not a valid link.', 'VALIDATION'); }
  if (url.protocol !== 'https:') throw new RemoteApplyError('Only https links can be filled.', 'VALIDATION');
  if (url.username || url.password) throw new RemoteApplyError('Links with a username or password are not accepted.', 'VALIDATION');
  url.hash = '';
  return url.toString();
}

function summarizeFill(run: RehearsalRecord): RemoteApplyView['fill'] {
  const fields = run.fields;
  if (!fields.length) return null;
  return {
    total: fields.length,
    filled: fields.filter((field) => field.filled).length,
    verified: fields.filter((field) => field.verified).length,
    aiDrafted: fields.filter((field) => field.draftedByAi && field.filled).length,
    needsYou: fields.filter((field) => field.status === 'NEEDS_USER_INPUT' && field.required).map((field) => field.label.replace(/\s+/g, ' ').trim().slice(0, 80)).slice(0, 10),
  };
}

function emailDraft(to: string, job: { title: string; company: string }): NonNullable<RemoteApplyView['email']> {
  const subject = `Application: ${job.title}`.slice(0, 200);
  const body = `Hello,\n\nI would like to apply for the ${job.title} role at ${job.company}. My CV is attached.\n\nKind regards`;
  return { to, subject, body, gmailUrl: gmailComposeUrl(to, subject, body), mailtoUrl: mailtoUrl(to, subject, body) };
}

function stateRefusal(state: RemoteApplyState): string {
  switch (state) {
    case 'SUBMITTING': return 'This application is already being submitted.';
    case 'SUBMITTED': return 'This application was already submitted.';
    case 'SUBMISSION_UNKNOWN': return 'This submission is not confirmed yet. Check your email or the portal before trying again.';
    case 'SKIPPED': return 'You skipped this application.';
    case 'REVIEW': return 'This application is waiting for your review.';
    default: return 'This application is not ready for that yet.';
  }
}
