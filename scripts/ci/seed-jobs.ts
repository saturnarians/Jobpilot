/**
 * Fills a database with realistic jobs for the load test and accessibility checks (never run against production
 * data: refuses when the database already has jobs from real sources).
 *   JOBPILOT_DB_PATH=… node --experimental-strip-types scripts/ci/seed-jobs.ts [count=5000]
 */
import { openDatabase } from '../../packages/persistence/src/open-database.ts';

const count = Number(process.argv[2] ?? 5000);
const store = await openDatabase();
const real = await store.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM job_sources WHERE id <> 'ci-load-fixture'");
if (Number(real?.n ?? 0) > 0) { console.error('Refusing: this database has real job sources.'); process.exit(1); }

const ROLES = ['Backend Engineer', 'Frontend Developer', 'Data Analyst', 'Product Designer', 'DevOps Engineer', 'Mobile Developer', 'QA Engineer', 'Product Manager', 'Data Scientist', 'Site Reliability Engineer'];
const LEVELS = ['Junior', '', 'Senior', 'Staff', 'Lead'];
const COMPANIES = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Paystack', 'Flutterwave', 'Moniepoint', 'Andela', 'Kuda'];
const PLACES: Array<[string, string]> = [['Remote', 'REMOTE'], ['Lagos, Nigeria', 'HYBRID'], ['London, UK', 'ONSITE'], ['Berlin, Germany', 'HYBRID'], ['Nairobi, Kenya', 'REMOTE'], ['New York, US', 'ONSITE']];
const TEXT = 'You will design, build and operate services used by thousands of people. We value clear writing, ownership and kindness. '.repeat(12);
const now = new Date().toISOString();
await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
  VALUES ('ci-load-fixture','CI fixture','https://feed.example/jobs','Test-owned fixture','CI fixture','["feed.example"]',1,$1,$1) ON CONFLICT (id) DO NOTHING`, [now]);
await store.transaction(async (tx) => {
  for (let i = 0; i < count; i++) {
    const role = `${LEVELS[i % LEVELS.length]} ${ROLES[i % ROLES.length]}`.trim();
    const [location, mode] = PLACES[i % PLACES.length];
    const pay = i % 3 === 0 ? [40_000 + (i % 9) * 15_000, 60_000 + (i % 9) * 20_000] : [null, null];
    const posted = new Date(Date.now() - (i % 60) * 86_400_000).toISOString();
    await tx.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank,active,pay_min,pay_max,pay_currency,pay_period,pay_source)
      VALUES ($1,'ci-load-fixture',$1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$9,$1,$1,0,1,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING`,
      [`ci-job-${i}`, role, COMPANIES[i % COMPANIES.length], location, mode, `${role} at ${COMPANIES[i % COMPANIES.length]}. ${TEXT}`,
        `https://jobs.example/apply/${i}`, `https://jobs.example/${i}`, posted, pay[0], pay[1], pay[0] ? 'USD' : null, pay[0] ? 'YEAR' : null, pay[0] ? 'STRUCTURED' : null]);
  }
});
console.log(`Seeded ${count} jobs.`);
store.close();
