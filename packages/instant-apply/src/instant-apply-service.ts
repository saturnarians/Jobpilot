import { priorityOf, readTenantFairShare, recordTurn, turnOrder } from '../../persistence/src/fair-turns.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';
import { extractJobPosting,judgePage, extractJobPostingFromSnapshot, type JobExtractionResult, type JobPageSnapshot, type NormalizedJobPosting } from '../../extraction/src/job-posting-extractor.ts';
import type { createPageJudge } from '../../extraction/src/page-kind.ts';
import { validateJobUrl } from '../../extraction/src/public-job-fetch.ts';

export type InstantApplyStatus = 'PENDING' | 'PROCESSING' | 'EXTRACTED' | 'FAILED' | 'CANCELLED';
export interface InstantApplySession {
  id:string; sourceUrl:string; sourceHost:string; status:InstantApplyStatus; job:NormalizedJobPosting|null;
  contentHash:string|null; extractionMethod:string|null; errorCode:string|null; errorMessage:string|null;
  createdAt:string; updatedAt:string; completedAt:string|null;
}
export class InstantApplyError extends Error {
  readonly code:'VALIDATION'|'NOT_FOUND'|'CONFLICT';
  constructor(message:string,code:'VALIDATION'|'NOT_FOUND'|'CONFLICT'){super(message);this.code=code;this.name='InstantApplyError';}
}
type Dependencies = {
  validateUrl?:(value:string)=>Promise<URL>;
  extract?:(value:string)=>Promise<JobExtractionResult>;
  extractSnapshot?:(snapshot:JobPageSnapshot,sourceUrl:string)=>Promise<JobExtractionResult>|JobExtractionResult;
  /** AI second opinion on pasted pages (extraction/page-kind.ts); without it the fixed rules decide. */
  askPageKind?:ReturnType<typeof createPageJudge>;
  maxAttempts?:number;
  /** Pages being read per tenant before other tenants go first (JOBPILOT_TENANT_FAIR_SHARE, fair-turns.ts). */
  tenantFairShare?:number;
  retryBaseMs?:number;
  retryMaxMs?:number;
  random?:()=>number;
};
type IntakeTask = {outboxId:string;sessionId:string;userId:string;tenantId:string;sourceUrl:string;snapshotJson:string|null;attempts:number;maxAttempts:number;leaseOwner:string};
const SESSION_COLUMNS = `id,source_url AS "sourceUrl",source_host AS "sourceHost",status,job_json AS "jobJson",
  content_hash AS "contentHash",extraction_method AS "extractionMethod",error_code AS "errorCode",
  error_message AS "errorMessage",created_at AS "createdAt",updated_at AS "updatedAt",completed_at AS "completedAt"`;

export class InstantApplyService {
  private readonly database:DatabasePort;
  private readonly validateUrl:(value:string)=>Promise<URL>;
  private readonly extract:(value:string)=>Promise<JobExtractionResult>;
  private readonly extractSnapshot:(snapshot:JobPageSnapshot,sourceUrl:string)=>Promise<JobExtractionResult>|JobExtractionResult;
  private readonly askPageKind:Dependencies['askPageKind'];
  private readonly maxAttempts:number;
  private readonly tenantFairShare:number;
  private readonly retryBaseMs:number;
  private readonly retryMaxMs:number;
  private readonly random:()=>number;
  private processing=false;

  constructor(database:DatabasePort,dependencies:Dependencies={}) {
    this.database=database;
    this.validateUrl=dependencies.validateUrl??validateJobUrl;
    this.extract=dependencies.extract??extractJobPosting;
    this.extractSnapshot=dependencies.extractSnapshot??extractJobPostingFromSnapshot;
    this.askPageKind=dependencies.askPageKind;
    this.maxAttempts=boundedInteger(dependencies.maxAttempts??5,1,10);
    this.tenantFairShare=dependencies.tenantFairShare??readTenantFairShare();
    this.retryBaseMs=boundedInteger(dependencies.retryBaseMs??1_000,100,60_000);
    this.retryMaxMs=boundedInteger(dependencies.retryMaxMs??15*60_000,this.retryBaseMs,60*60_000);
    this.random=dependencies.random??Math.random;
  }

  async createIntake(userId:string,tenantId:string,sourceUrl:string,idempotencyKey:string,policyVersion:string,snapshotInput?:unknown):Promise<{session:InstantApplySession;created:boolean}> {
    if(!userId||!tenantId)throw new InstantApplyError('An authenticated tenant is required.','VALIDATION');
    if(typeof idempotencyKey!=='string'||!idempotencyKey.trim()||idempotencyKey.length>128||/[\r\n]/.test(idempotencyKey))throw new InstantApplyError('A valid Idempotency-Key header is required.','VALIDATION');
    if(policyVersion!=='1')throw new InstantApplyError('A current job-page processing consent is required.','VALIDATION');
    let url:URL;
    try{url=await this.validateUrl(sourceUrl);}catch(error){if(error instanceof InstantApplyError)throw error;throw new InstantApplyError('The job URL is invalid, unavailable, or points to a restricted network address.','VALIDATION');}
    const canonicalUrl=url.toString();
    const snapshot=snapshotInput===undefined?null:validateSnapshot(snapshotInput);
    const payloadHash=createHash('sha256').update(JSON.stringify({sourceUrl:canonicalUrl,snapshot,processJobPage:true,policyVersion})).digest('hex');
    const id=randomUUID(),outboxId=randomUUID(),now=new Date().toISOString();
    try {
      const session=await this.database.transaction(async(tx)=>{
        const existing=await tx.queryOne<{id:string;payloadHash:string}>(`SELECT s.id,i.payload_hash AS "payloadHash"
          FROM instant_apply_idempotency i JOIN instant_apply_sessions s ON s.id=i.session_id
          WHERE i.user_id=$1 AND i.tenant_id=$2 AND i.idempotency_key=$3 FOR UPDATE`,[userId,tenantId,idempotencyKey]);
        if(existing){
          if(existing.payloadHash!==payloadHash)throw new InstantApplyError('This idempotency key was already used with a different job URL.','CONFLICT');
          const found=await this.getSessionWith(tx,existing.id,userId,tenantId);
          if(!found)throw new InstantApplyError('Intake session not found.','NOT_FOUND');
          return {session:found,created:false};
        }
        await tx.execute(`INSERT INTO instant_apply_sessions
          (id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING',$8,$9)`,[id,userId,tenantId,canonicalUrl,url.hostname,policyVersion,now,now,now]);
        const idem=await tx.execute(`INSERT INTO instant_apply_idempotency(user_id,tenant_id,idempotency_key,payload_hash,session_id,created_at)
          VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,tenant_id,idempotency_key) DO NOTHING`,
          [userId,tenantId,idempotencyKey,payloadHash,id,now]);
        if(!idem.changes){
          await tx.execute('DELETE FROM instant_apply_sessions WHERE id=$1',[id]);
          const raced=await tx.queryOne<{id:string;payloadHash:string}>(`SELECT s.id,i.payload_hash AS "payloadHash"
            FROM instant_apply_idempotency i JOIN instant_apply_sessions s ON s.id=i.session_id
            WHERE i.user_id=$1 AND i.tenant_id=$2 AND i.idempotency_key=$3`,[userId,tenantId,idempotencyKey]);
          if(!raced||raced.payloadHash!==payloadHash)throw new InstantApplyError('This idempotency key was already used with a different job URL.','CONFLICT');
          const existingSession=await this.getSessionWith(tx,raced.id,userId,tenantId);
          if(!existingSession)throw new InstantApplyError('Intake session not found.','NOT_FOUND');
          return {session:existingSession,created:false};
        }
        if(snapshot)await tx.execute('INSERT INTO instant_apply_snapshots(session_id,snapshot_json,created_at) VALUES($1,$2,$3)',[id,JSON.stringify(snapshot),now]);
        await tx.execute(`INSERT INTO instant_apply_outbox(id,session_id,status,attempts,max_attempts,available_at,created_at,updated_at,priority)
          VALUES($1,$2,'PENDING',0,$3,$4,$5,$6,$7)`,[outboxId,id,this.maxAttempts,now,now,now,priorityOf(idempotencyKey)]);
        const created=await this.getSessionWith(tx,id,userId,tenantId);
        if(!created)throw new InstantApplyError('Could not create intake session.','CONFLICT');
        return {session:created,created:true};
      });
      return session;
    }catch(error){throw error;}
  }

  async getSession(id:string,userId:string,tenantId:string):Promise<InstantApplySession|null>{
    return this.getSessionWith(this.database,id,userId,tenantId);
  }

  async cancelSession(id:string,userId:string,tenantId:string):Promise<InstantApplySession>{
    await this.database.transaction(async(tx)=>{
      const result=await tx.execute(`UPDATE instant_apply_sessions SET status='CANCELLED',updated_at=$1,completed_at=$1
        WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND status IN ('PENDING','PROCESSING')`,[new Date().toISOString(),id,userId,tenantId]);
      if(result.changes){
        await tx.execute(`UPDATE instant_apply_outbox SET status='CANCELLED',lease_owner=NULL,lease_until=NULL,updated_at=$1
          WHERE session_id=$2 AND status IN ('PENDING','PROCESSING')`,[new Date().toISOString(),id]);
        await tx.execute('DELETE FROM instant_apply_snapshots WHERE session_id=$1',[id]);
      }
    });
    const session=await this.getSession(id,userId,tenantId);
    if(!session)throw new InstantApplyError('Intake session not found.','NOT_FOUND');
    if(session.status!=='CANCELLED')throw new InstantApplyError('Only pending or processing sessions can be cancelled.','CONFLICT');
    return session;
  }

  async retrySession(id:string,userId:string,tenantId:string):Promise<InstantApplySession>{
    await this.database.transaction(async(tx)=>{
      const now=new Date().toISOString();
      const result=await tx.execute(`UPDATE instant_apply_sessions SET status='PENDING',error_code=NULL,error_message=NULL,updated_at=$1,completed_at=NULL
        WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND status='FAILED'`,[now,id,userId,tenantId]);
      if(result.changes)await tx.execute(`UPDATE instant_apply_outbox SET status='PENDING',attempts=0,available_at=$1,lease_owner=NULL,lease_until=NULL,last_error_code=NULL,dead_lettered_at=NULL,updated_at=$1
        WHERE session_id=$2`,[now,id]);
    });
    const session=await this.getSession(id,userId,tenantId);
    if(!session)throw new InstantApplyError('Intake session not found.','NOT_FOUND');
    if(session.status!=='PENDING')throw new InstantApplyError('Only failed sessions can be retried.','CONFLICT');
    return session;
  }

  /** The user says a page refused as NOT_A_JOB is a job after all: continue with what was read from it. */
  async acceptPage(id:string,userId:string,tenantId:string):Promise<InstantApplySession>{
    const result=await this.database.execute(`UPDATE instant_apply_sessions SET status='EXTRACTED',error_code=NULL,error_message=NULL,updated_at=$1
      WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND status='FAILED' AND error_code='NOT_A_JOB'`,[new Date().toISOString(),id,userId,tenantId]);
    const session=await this.getSession(id,userId,tenantId);
    if(!session)throw new InstantApplyError('Intake session not found.','NOT_FOUND');
    if(!result.changes)throw new InstantApplyError('This page was not refused, so there is nothing to change.','CONFLICT');
    return session;
  }

  /**
   * Compatibility helper for deterministic in-process tests. Production execution
   * is performed by apps/worker, never by the API server.
   */
  async processPending():Promise<void>{
    if(this.processing)return;
    this.processing=true;
    const workerId='test-worker:'+randomUUID();
    try {
      while(await this.processOne(workerId)) { /* drain currently available work */ }
    } finally {
      this.processing=false;
    }
  }

  /** Claim and process one durable outbox item. Safe across independent processes. */
  async processOne(workerId:string,leaseMs=60_000):Promise<boolean>{
    if(!workerId||workerId.length>128)throw new Error('A bounded worker identity is required.');
    const task=await this.claimNext(workerId,leaseMs);
    if(!task)return false;
    try {
      const result=task.snapshotJson
        ? await this.extractSnapshot(JSON.parse(task.snapshotJson) as JobPageSnapshot,task.sourceUrl)
        : await this.extract(task.sourceUrl);
      if(!result.job.title&&!result.job.description)throw new Error('NO_JOB_CONTENT');
      // Only links people paste are questioned: "queue:" intakes come from JobPilot's own job list.
      const fromJobList=await this.database.queryOne(`SELECT 1 AS found FROM instant_apply_idempotency WHERE session_id=$1 AND idempotency_key LIKE 'queue:%'`,[task.sessionId]);
      const notAJob=fromJobList?undefined:await judgePage(result,this.askPageKind&&((page)=>this.askPageKind!(page,task.userId)));
      const now=new Date().toISOString();
      await this.database.transaction(async(tx)=>{
        // Lease owner is a fencing token: a stale worker cannot complete a reclaimed job.
        const completed=await tx.execute(`UPDATE instant_apply_outbox
          SET status='COMPLETED',lease_owner=NULL,lease_until=NULL,last_error_code=NULL,updated_at=$1
          WHERE id=$2 AND status='PROCESSING' AND lease_owner=$3`,[now,task.outboxId,task.leaseOwner]);
        if(!completed.changes)return;
        if(notAJob){
          // What was read is kept, so the user can overrule this (acceptPage).
          await tx.execute(`UPDATE instant_apply_sessions SET status='FAILED',job_json=$1,content_hash=$2,extraction_method=$3,
            error_code='NOT_A_JOB',error_message=$4,updated_at=$5,completed_at=$5
            WHERE id=$6 AND user_id=$7 AND tenant_id=$8 AND status='PROCESSING'`,
            [JSON.stringify(result.job),result.contentHash,result.method,notAJob,now,task.sessionId,task.userId,task.tenantId]);
          return;
        }
        await tx.execute(`UPDATE instant_apply_sessions SET status='EXTRACTED',job_json=$1,content_hash=$2,extraction_method=$3,
          error_code=NULL,error_message=NULL,updated_at=$4,completed_at=$4
          WHERE id=$5 AND user_id=$6 AND tenant_id=$7 AND status='PROCESSING'`,
          [JSON.stringify(result.job),result.contentHash,result.method,now,task.sessionId,task.userId,task.tenantId]);
        await tx.execute('DELETE FROM instant_apply_snapshots WHERE session_id=$1',[task.sessionId]);
      });
    } catch {
      await this.recordFailure(task);
    }
    return true;
  }

  private async recordFailure(task:IntakeTask):Promise<void>{
    const now=new Date();
    const nowIso=now.toISOString();
    await this.database.transaction(async(tx)=>{
      const current=await tx.queryOne<{attempts:number|string;maxAttempts:number|string}>(`SELECT attempts,max_attempts AS "maxAttempts"
        FROM instant_apply_outbox WHERE id=$1 AND status='PROCESSING' AND lease_owner=$2`,[task.outboxId,task.leaseOwner]);
      if(!current)return; // The lease expired and another worker owns the item.
      const attempts=Number(current.attempts);
      const exhausted=attempts>=Number(current.maxAttempts);
      if(exhausted){
        const changed=await tx.execute(`UPDATE instant_apply_outbox SET status='FAILED',lease_owner=NULL,lease_until=NULL,
          last_error_code='EXTRACTION_FAILED',dead_lettered_at=$1,updated_at=$1
          WHERE id=$2 AND status='PROCESSING' AND lease_owner=$3`,[nowIso,task.outboxId,task.leaseOwner]);
        if(changed.changes)await tx.execute(`UPDATE instant_apply_sessions SET status='FAILED',error_code='EXTRACTION_FAILED',
          error_message='We could not extract a usable job description after several attempts.',updated_at=$1,completed_at=$1
          WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND status='PROCESSING'`,[nowIso,task.sessionId,task.userId,task.tenantId]);
        return;
      }
      const delayMs=retryDelay(attempts,this.retryBaseMs,this.retryMaxMs,this.random);
      const availableAt=new Date(now.getTime()+delayMs).toISOString();
      const changed=await tx.execute(`UPDATE instant_apply_outbox SET status='PENDING',available_at=$1,lease_owner=NULL,lease_until=NULL,
        last_error_code='EXTRACTION_FAILED',updated_at=$2
        WHERE id=$3 AND status='PROCESSING' AND lease_owner=$4`,[availableAt,nowIso,task.outboxId,task.leaseOwner]);
      if(changed.changes)await tx.execute(`UPDATE instant_apply_sessions SET status='PENDING',error_code='EXTRACTION_RETRY_SCHEDULED',
        error_message='Job page extraction is temporarily unavailable. JobPilot will retry automatically.',
        updated_at=$1,completed_at=NULL
        WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND status='PROCESSING'`,[nowIso,task.sessionId,task.userId,task.tenantId]);
    });
  }

  private async claimNext(workerId:string,leaseMs:number):Promise<IntakeTask|null>{
    const now=new Date();
    const nowIso=now.toISOString();
    const leaseUntil=new Date(now.getTime()+boundedInteger(leaseMs,5_000,5*60_000)).toISOString();
    const leaseOwner=workerId+':'+randomUUID();
    return this.database.transaction(async(tx)=>{
      // Expired jobs that exhausted their retry budget become terminal before new claims.
      const expired=await tx.query<{outboxId:string;sessionId:string;userId:string;tenantId:string}>(`SELECT o.id AS "outboxId",
        o.session_id AS "sessionId",s.user_id AS "userId",s.tenant_id AS "tenantId"
        FROM instant_apply_outbox o JOIN instant_apply_sessions s ON s.id=o.session_id
        WHERE o.status='PROCESSING' AND o.lease_until<=$1 AND o.attempts>=o.max_attempts`,[nowIso]);
      for(const item of expired){
        const changed=await tx.execute(`UPDATE instant_apply_outbox SET status='FAILED',lease_owner=NULL,lease_until=NULL,
          last_error_code='WORKER_LEASE_EXPIRED',dead_lettered_at=$1,updated_at=$1
          WHERE id=$2 AND status='PROCESSING' AND lease_until<=$1 AND attempts>=max_attempts`,[nowIso,item.outboxId]);
        if(changed.changes)await tx.execute(`UPDATE instant_apply_sessions SET status='FAILED',error_code='WORKER_LEASE_EXPIRED',
          error_message='JobPilot could not finish processing this job page. Please retry it.',
          updated_at=$1,completed_at=$1 WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND status='PROCESSING'`,
          [nowIso,item.sessionId,item.userId,item.tenantId]);
      }
      // Whose turn (fair-turns.ts): tenants under their fair share, pages a person pasted before the pipeline's own,
      // then the tenant and user with the fewest pages being read and served longest ago. Reads only ready and running rows.
      const ready=`(o.status='PENDING' AND o.available_at<=$1) OR (o.status='PROCESSING' AND o.lease_until<=$1)`;
      const turn=await tx.queryOne<{userId:string}>(`WITH r0 AS (
          SELECT s.user_id,s.tenant_id,o.priority,o.available_at FROM instant_apply_outbox o JOIN instant_apply_sessions s ON s.id=o.session_id
          WHERE o.status='PENDING' AND o.available_at<=$1 AND o.attempts<o.max_attempts AND s.status IN ('PENDING','PROCESSING')
          UNION ALL SELECT s.user_id,s.tenant_id,o.priority,o.available_at FROM instant_apply_outbox o JOIN instant_apply_sessions s ON s.id=o.session_id
          WHERE o.status='PROCESSING' AND o.lease_until<=$1 AND o.attempts<o.max_attempts AND s.status IN ('PENDING','PROCESSING')),
        ready AS (SELECT user_id,tenant_id,MIN(priority) AS priority,MIN(available_at) AS first FROM r0 GROUP BY user_id,tenant_id),
        busy AS (SELECT s.user_id,s.tenant_id FROM instant_apply_outbox o JOIN instant_apply_sessions s ON s.id=o.session_id WHERE o.status='PROCESSING' AND o.lease_until>$1),
        t AS (SELECT tenant_id,COUNT(*) AS running FROM busy GROUP BY tenant_id),
        u AS (SELECT user_id,COUNT(*) AS running FROM busy GROUP BY user_id)
        SELECT r.user_id AS "userId" FROM ready r LEFT JOIN t ON t.tenant_id=r.tenant_id LEFT JOIN u ON u.user_id=r.user_id
        LEFT JOIN queue_turns q ON q.queue='intake' AND q.user_id=r.user_id
        ORDER BY ${turnOrder('intake','$2')} LIMIT 1`,[nowIso,this.tenantFairShare]);
      if(!turn)return null;
      const row=await tx.queryOne<IntakeTask>(`SELECT o.id AS "outboxId",o.session_id AS "sessionId",
        s.user_id AS "userId",s.tenant_id AS "tenantId",s.source_url AS "sourceUrl",
        p.snapshot_json AS "snapshotJson",o.attempts AS attempts,o.max_attempts AS "maxAttempts"
        FROM instant_apply_outbox o JOIN instant_apply_sessions s ON s.id=o.session_id
        LEFT JOIN instant_apply_snapshots p ON p.session_id=s.id
        WHERE s.user_id=$2 AND (${ready}) AND o.attempts<o.max_attempts AND s.status IN ('PENDING','PROCESSING')
        ORDER BY o.priority,o.available_at,o.created_at LIMIT 1 FOR UPDATE OF o`,[nowIso,turn.userId]);
      if(!row)return null;
      await recordTurn(tx,'intake',row.userId,row.tenantId,nowIso);
      const changed=await tx.execute(`UPDATE instant_apply_outbox SET status='PROCESSING',attempts=attempts+1,
        lease_owner=$1,lease_until=$2,updated_at=$3
        WHERE id=$4 AND attempts<max_attempts AND
          ((status='PENDING' AND available_at<=$3) OR (status='PROCESSING' AND lease_until<=$3))`,
        [leaseOwner,leaseUntil,nowIso,row.outboxId]);
      if(!changed.changes)return null;
      await tx.execute(`UPDATE instant_apply_sessions SET status='PROCESSING',updated_at=$1
        WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND status IN ('PENDING','PROCESSING')`,
        [nowIso,row.sessionId,row.userId,row.tenantId]);
      return {...row,attempts:Number(row.attempts)+1,maxAttempts:Number(row.maxAttempts),leaseOwner};
    });
  }

  private async getSessionWith(tx:QueryExecutor,id:string,userId:string,tenantId:string):Promise<InstantApplySession|null>{
    const row=await tx.queryOne<Record<string,unknown>>(`SELECT ${SESSION_COLUMNS} FROM instant_apply_sessions
      WHERE id=$1 AND user_id=$2 AND tenant_id=$3`,[id,userId,tenantId]);
    if(!row)return null;
    const {jobJson,...session}=row as Record<string,any>;
    return {...session,job:jobJson?JSON.parse(jobJson) as NormalizedJobPosting:null} as InstantApplySession;
  }
}

function validateSnapshot(value:unknown):JobPageSnapshot{
  if(!value||typeof value!=='object'||Array.isArray(value))throw new InstantApplyError('The captured page snapshot is invalid.','VALIDATION');
  const input=value as Record<string,unknown>;
  const allowed=new Set(['title','description','siteName','visibleText','structuredData']);
  if(Object.keys(input).some((key)=>!allowed.has(key)))throw new InstantApplyError('The captured page snapshot contains unsupported fields.','VALIDATION');
  const bounded=(field:string,max:number,required=false):string|null=>{
    const item=input[field];
    if((item===null||item===undefined)&&!required)return null;
    if(typeof item!=='string'||(required&&!item.trim())||item.length>max)throw new InstantApplyError('The captured page snapshot exceeds the allowed shape or size.','VALIDATION');
    return item.trim();
  };
  const structuredDataInput=input.structuredData;
  if(!Array.isArray(structuredDataInput)||structuredDataInput.length>3||structuredDataInput.some((item)=>typeof item!=='string'||item.length>8_000))
    throw new InstantApplyError('The captured page snapshot contains invalid structured data.','VALIDATION');
  const snapshot:JobPageSnapshot={title:bounded('title',300)??'',description:bounded('description',1_000),siteName:bounded('siteName',200),visibleText:bounded('visibleText',12_000,true)??'',structuredData:structuredDataInput as string[]};
  if(Buffer.byteLength(JSON.stringify(snapshot),'utf8')>20_000)throw new InstantApplyError('The captured page snapshot is too large.','VALIDATION');
  return snapshot;
}

function boundedInteger(value:number,min:number,max:number):number{
  if(!Number.isInteger(value)||value<min||value>max)throw new Error('Worker configuration is outside its allowed range.');
  return value;
}

function retryDelay(attempt:number,baseMs:number,maxMs:number,random:()=>number):number{
  const ceiling=Math.min(maxMs,baseMs*2**Math.max(0,attempt-1));
  const sample=Math.min(1,Math.max(0,random()));
  return Math.max(1,Math.floor(ceiling*(0.5+sample*0.5)));
}
