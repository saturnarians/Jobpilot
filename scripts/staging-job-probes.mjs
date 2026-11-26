import { extractJobPosting } from '../packages/extraction/src/job-posting-extractor.ts';

const raw = process.env.JOBPILOT_STAGING_PROBE_URLS;

function safeTarget(value) {
  try {
    const url = new URL(value);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return 'invalid-url';
  }
}

function report(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (!raw) {
  report({ suite: 'public-job-staging-probes', status: 'skipped', reason: 'JOBPILOT_STAGING_PROBE_URLS is not configured.' });
} else {
  let probes;
  try {
    probes = JSON.parse(raw);
    if (!Array.isArray(probes) || probes.length < 1 || probes.length > 5) {
      throw new Error('Configure between one and five probe URLs.');
    }
  } catch (error) {
    report({ suite: 'public-job-staging-probes', status: 'warning', reason: error.message });
    probes = [];
  }

  // Run sequentially to avoid creating unnecessary load on third-party job sites.
  for (const [index, entry] of probes.entries()) {
    const url = typeof entry === 'string' ? entry : entry?.url;
    if (typeof entry === 'object' && entry?.enabled === false) {
      report({ suite: 'public-job-staging-probes', label: entry?.label ?? `probe-${index + 1}`, target: safeTarget(url), status: 'skipped', reason: 'Disabled after source terms review.' });
      continue;
    }
    const label = typeof entry === 'object' && entry?.label ? String(entry.label).slice(0, 80) : `probe-${index + 1}`;
    const target = safeTarget(url);
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw new Error('Probe URL must be public HTTPS without embedded credentials.');
      }

      const result = await extractJobPosting(url);
      const title = result.job.title ?? '';
      const description = result.job.description ?? '';
      const antiBot = /access denied|verify (that )?you are human|checking your browser|captcha|security challenge|automated requests|temporarily blocked/i
        .test(`${title} ${description}`);
      const warnings = [];
      if (antiBot) warnings.push('POSSIBLE_ANTI_BOT_RESPONSE');
      if (result.method !== 'JSON_LD') warnings.push('JOBPOSTING_JSON_LD_MISSING');
      if (!result.job.title) warnings.push('JOB_TITLE_MISSING');
      if (!result.job.company) warnings.push('HIRING_ORGANIZATION_MISSING');

      report({
        suite: 'public-job-staging-probes',
        label,
        target,
        status: warnings.length ? 'warning' : 'ok',
        extractionMethod: result.method,
        titlePresent: Boolean(result.job.title),
        companyPresent: Boolean(result.job.company),
        warnings,
      });
    } catch (error) {
      report({
        suite: 'public-job-staging-probes',
        label,
        target,
        status: 'warning',
        warnings: ['FETCH_OR_EXTRACTION_FAILED'],
        error: error instanceof Error ? error.message : 'Unknown probe failure',
      });
    }
  }
}
