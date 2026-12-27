/** First-run setup (/welcome, docs/features/onboarding.md): read the CV, save the job searches, choose how JobPilot applies, then apply to the first matches. */
import { clientScript, icon, page } from './layout.ts';

const script = clientScript('app.client.ts') + clientScript('welcome.client.ts');
const scores = [5, 6, 7, 8, 9].map((score) => `<option value="${score}"${score === 7 ? ' selected' : ''}>${score} or more</option>`).join('');

/** Tick-box chips plus a box to add more. */
const chips = (id: string, label: string, help: string, placeholder: string, max: number) => `<fieldset class="chip-field" id="${id}"><legend>${label}</legend><p id="${id}-help" class="muted">${help}</p>
<div class="chip-box"><span class="chips"></span><input type="text" maxlength="${max}" placeholder="${placeholder}" aria-label="Add: ${label}" aria-describedby="${id}-help" autocomplete="off" enterkeyhint="done"><button type="button" class="secondary">Add</button></div></fieldset>`;

export function renderWelcomePage(): { html: string; nonce: string } {
  return page(`<div class="setup"><header class="setup-head"><span class="brand">JobPilot</span>
<p class="steps"><span id="step-text">Step 1 of 4</span><span class="dots" aria-hidden="true"><i></i><i></i><i></i><i></i></span></p></header>
<div id="loading" role="status">Loading…</div><div id="failed" role="alert" hidden></div>
<div id="content-body" hidden>

<section id="step-1" hidden>
<div id="cv-choose"><h1 tabindex="-1">Upload your resume</h1><p class="lead">JobPilot reads your skills, experience and education from it.</p>
<label id="drop" class="dropzone" for="cv-file"><span class="round-icon">${icon('M12 16V5M7 10l5-5 5 5M5 20h14')}</span><strong>Drop your resume here or click to upload</strong><span class="chip">PDF, DOC or DOCX, up to 5 MB</span></label>
<input id="cv-file" class="visually-hidden" type="file" accept=".pdf,.docx,.doc,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword">
<p id="cv-error" class="error" role="alert" hidden></p>
<p class="center"><button id="cv-later" type="button" class="link">I will add my resume later</button></p></div>
<div id="cv-reading" hidden><h1 tabindex="-1">Reading your resume</h1><p class="lead">This usually takes a few seconds.</p>
<ol class="progress-list" role="status"><li id="doing-upload">Checking and saving your file</li><li id="doing-read">Finding your experience, skills and education</li></ol></div>
<div id="cv-read" hidden><span class="round-icon done">${icon('M5 12l5 5 9-10')}</span><h1 tabindex="-1">We read your resume</h1><p class="lead">Check what we found. You can correct any of it later on the Resume page.</p>
<div class="cv-card"><p><strong id="cv-name"></strong><span id="cv-label" class="muted"></span></p><p id="cv-counts" class="muted"></p><p id="cv-skills" class="chips"></p></div>
<p id="cv-warning" class="notice" hidden></p>
<p class="center"><span id="cv-source" class="muted"></span><br><button id="cv-replace" type="button" class="link">Use another file</button></p>
<div class="setup-foot"><span id="cv-note" role="status" class="muted"></span><button id="cv-next" type="button">Save and continue</button></div></div>
</section>

<section id="step-2" hidden><h1 tabindex="-1">What are you looking for?</h1><p class="lead">We suggest job titles from your resume. Change anything that does not look right.</p>
<div class="tabs" role="group" aria-label="Search settings"><button id="tab-basic" type="button" aria-pressed="true">Basic</button><button id="tab-filters" type="button" aria-pressed="false">Filters</button></div>
<form id="search-form" novalidate>
<div id="pane-basic">${chips('titles', 'Job titles', 'Pick up to 5. Each one becomes a saved search. Short, common titles find the most jobs.', 'Add a job title, e.g. Frontend Developer', 100)}
<fieldset id="work-where" class="choices"><legend>Are you looking for remote or local jobs?</legend>
<label class="choice"><input type="radio" name="work-where" value="REMOTE"><span><strong>Remote</strong><span class="muted">Work from home, for employers that hire where you live.</span></span></label>
<label class="choice"><input type="radio" name="work-where" value="LOCAL"><span><strong id="local-name">Local</strong><span class="muted">On-site or hybrid jobs where you live.</span></span></label>
<label class="choice"><input type="radio" name="work-where" value=""><span><strong>Both</strong><span class="muted">Remote jobs and jobs where you live.</span></span></label></fieldset>
<label for="where">Location</label><input id="where" maxlength="100" placeholder="e.g. Nigeria, Lagos or Anywhere" autocomplete="off" aria-describedby="where-help"><p id="where-help" class="muted"></p>
${chips('avoid', 'Words to avoid', 'Jobs with these words in the title or company name are left out, e.g. Senior, or a company.', 'Add a word or company', 60)}</div>
<div id="pane-filters" class="form-grid" hidden>
<div><label for="score">Recommend jobs scoring at least (out of 10)</label><select id="score">${scores}</select></div>
<div><label for="pay">Minimum pay per year</label><input id="pay" type="number" min="1" max="100000000" inputmode="numeric" placeholder="e.g. 60000"></div>
<div><label for="currency">Currency</label><select id="currency">${['USD', 'EUR', 'GBP', 'NGN', 'CAD', 'AUD', 'INR', 'ZAR', 'KES'].map((code) => `<option>${code}</option>`).join('')}</select></div>
<label class="check wide"><input id="pay-only" type="checkbox"> With a minimum pay, leave out jobs that do not say what they pay</label></div>
<div class="setup-foot"><span id="search-note" role="status" class="muted"></span><button id="back" type="button" class="secondary">Previous</button><button id="search-next" type="submit">Continue</button></div></form></section>

<section id="step-3" hidden><h1 tabindex="-1">How should JobPilot apply?</h1><p class="lead">It works through the jobs that match your search. You can change this any time under Automation.</p>
<form id="apply-form"><div class="choices">
<label class="choice"><input id="auto-prepare" type="checkbox" checked aria-describedby="auto-prepare-consent"><span><strong>Prepare my matches automatically</strong><span id="auto-prepare-consent" class="muted"></span></span></label>
<label class="choice"><input id="auto-fill" type="checkbox" checked aria-describedby="auto-fill-consent"><span><strong>Also fill their application forms</strong><span id="auto-fill-consent" class="muted"></span></span></label>
<label class="choice"><input id="digest" type="checkbox" checked><span><strong>Email me when jobs are waiting</strong><span class="muted">At most once a day, only when there are new matches or filled forms.</span></span></label>
</div>
<fieldset id="apply-mode" class="choices"><legend>Who presses Submit?</legend>
<label class="choice"><input type="radio" name="apply-mode" value="APPROVAL_REQUIRED" checked><span><strong>Ask me before submitting</strong><span class="muted">JobPilot fills the form and shows it to you. It submits only after you check it and press Submit.</span></span></label>
<label class="choice"><input type="radio" name="apply-mode" value="MANUAL"><span><strong>I submit everything myself</strong><span class="muted">JobPilot finds jobs, drafts and fills forms. It never presses Submit.</span></span></label>
<label class="choice"><input type="radio" name="apply-mode" value="AUTONOMOUS" aria-describedby="auto-submit-consent"><span><strong>Let JobPilot submit for me</strong><span id="auto-submit-consent" class="muted">On supported sites, JobPilot fills and submits your matches without showing you the form first, up to the daily limit. Forms that need your input still wait for you.</span></span></label></fieldset>
<div class="setup-foot"><span id="apply-note" role="status" class="muted"></span><button id="apply-back" type="button" class="secondary">Previous</button><button id="apply-next" type="submit">Continue</button></div></form></section>

<section id="step-4" hidden>
<div id="finding"><h1 tabindex="-1">Finding your first matches</h1><p class="lead">JobPilot is comparing open jobs with your resume. This can take a minute.</p><ol class="progress-list" role="status"><li class="now">Scoring jobs</li></ol></div>
<div id="found" hidden><span id="found-icon" class="round-icon">${icon('M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5')}</span><h1 id="found-title" tabindex="-1"></h1><p id="found-text" class="lead"></p>
<ol id="matches" class="matches"></ol><div id="searched" class="cv-card"><p class="muted">You searched for</p><p id="searched-for" class="chips"></p></div>
<p id="apply-consent" class="muted center" hidden>Apply opens the job in JobPilot to prepare your application. Nothing is submitted until you choose to.</p>
<p class="center actions"><a id="see-all" class="button" href="/jobs?view=recommended">See all matches</a> <button id="change" type="button" class="secondary">Change my search</button></p>
<p class="center"><a href="/dashboard">Go to my dashboard</a></p></div></section>

<p id="skip-line" class="center muted"><button id="skip" type="button" class="link">Skip setup and look around</button> <span id="skip-note" role="status"></span></p>
</div></div>`, script, 'Set up');
}
