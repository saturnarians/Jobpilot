/**
 * Jobs page (/jobs): a list beside the chosen job. Three views: matched jobs scored 1-10 against the resume
 * (docs/features/recommendations.md), every collected job (docs/features/job-sources.md), and the saved searches.
 */
import { clientScript, page } from './layout.ts';
import { frame, subnav } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('jobs.client.ts');
const scores = Array.from({ length: 10 }, (_, index) => 10 - index)
  .map((score) => `<option value="${score}"${score === 7 ? ' selected' : ''}>${score}${score === 10 ? '' : ' or more'}</option>`).join('');

export function renderJobsPage(): { html: string; nonce: string } {
  return page(frame('Jobs', 'Open roles from company career pages and public job APIs.', `${subnav('Jobs', [['/jobs?view=recommended', 'Matched'], ['/jobs', 'All jobs'], ['/jobs?view=searches', 'Saved searches']], '')}
<div id="jobs-view"><div class="job-tools">
<form id="search" class="job-search" role="search" hidden>
<div><label for="query">Role, skill or company</label><input id="query" type="search" maxlength="100" placeholder="e.g. backend engineer"></div>
<div><label for="location">Location</label><input id="location" type="search" maxlength="100" placeholder="e.g. Nigeria, Lagos or Anywhere"></div>
<div><label for="mode">Work arrangement</label><select id="mode"><option value="">Any</option><option value="REMOTE">Remote</option><option value="HYBRID">Hybrid</option><option value="ONSITE">On-site</option><option value="LOCAL">Local (all but remote)</option></select></div>
<button type="submit">Search</button></form>
<div id="rec-tools" class="job-search" hidden><div><label for="min">Show jobs scoring at least</label><select id="min">${scores}</select></div><button id="refresh" type="button" class="secondary">Score new jobs now</button></div>
<details id="save-panel" hidden><summary>Save this search</summary><div class="job-search"><div><label for="save-name">Name</label><input id="save-name" maxlength="100" placeholder="e.g. Remote backend roles"></div>
<div><label for="save-min">Recommend jobs scoring at least</label><select id="save-min">${scores}</select></div><button id="save-confirm" type="button">Save search</button></div>
<p class="muted">With no location, JobPilot looks in the country on your <a href="/resume">resume</a> and at remote jobs open to it. Write “Anywhere” for every country. JobPilot scores new matches against your resume every few hours and adds the best to your queue. Nothing is submitted unless you turn on auto-submit for the search. <a href="/jobs/chat">Describe the job you want in a chat instead</a></p><p id="save-result" class="muted" role="status"></p></details>
<p id="ai-today" class="notice" role="status" hidden></p>
<p id="jobs-status" class="muted" role="status"></p></div>
<div id="split" class="jobs-split"><div class="job-list"><ol id="results"></ol>
<section id="similar-box" class="similar-jobs" aria-labelledby="similar-title" hidden><h2 id="similar-title">Similar to your search</h2><p id="similar-note" class="muted"></p><ol id="similar"></ol></section>
<p class="actions"><button id="more" type="button" class="secondary" hidden>Show more</button> <button id="score-ai" type="button" class="secondary" hidden>Score these with AI</button></p><p id="score-ai-status" class="muted" role="status"></p>
<p class="muted">Scores marked <span class="score estimate">est.</span> come from matching words only, used when no AI model is set up or today's AI limit is reached. Estimates never enter your queue while AI scoring is available.</p></div>
<section id="detail" tabindex="0" aria-labelledby="detail-title" hidden></section></div></div>
<section id="searches-view" aria-label="Saved searches" hidden><ul id="searches" class="searches"></ul><p id="searches-status" class="muted" role="status"></p><p><a href="/jobs">Search all jobs to save another one</a></p></section>`), script, 'Jobs', '/jobs');
}
