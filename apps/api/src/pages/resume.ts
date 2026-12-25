/** Resume pages: contact details (/resume), experience and education, skills and the rest, CV files and candidate profiles. */
import { clientScript, page } from './layout.ts';
import { frame, subnav } from './list.ts';

const shared = clientScript('app.client.ts');
const editScript = shared + clientScript('resume.client.ts');
const filesScript = shared + clientScript('resume-cv.client.ts');
const profilesScript = shared + clientScript('profiles.client.ts');
const TABS = [['/resume', 'Details'], ['/resume/experience', 'Experience'], ['/resume/skills', 'Skills'], ['/resume/cv', 'CV files'], ['/resume/profiles', 'Profiles']] as const;

function resumePage(path: typeof TABS[number][0], title: string, intro: string, content: string, script: string): { html: string; nonce: string } {
  return page(subnav('Resume', TABS, path) + frame(title, intro, content), script, title, '/resume');
}

/** A page that edits part of the resume. resume.client.ts fills in whichever parts are on it and leaves the rest alone. */
const editor = (path: typeof TABS[number][0], title: string, intro: string, sections: string) => resumePage(path, title, intro, `<p id="first" class="notice" hidden>No resume yet. The quickest start is to <a href="/resume/cv">fill it from your CV file</a>, or type it in below.</p>
<form id="resume-form">${sections}
<div class="save-bar"><button id="save" type="submit">Save</button><p id="status" role="status"></p></div></form>`, editScript);

const entries = (key: string, title: string, add: string) => `<section aria-labelledby="${key}-title"><h2 id="${key}-title">${title}</h2><div id="${key}"></div><button id="add-${key}" type="button" class="secondary">${add}</button></section>`;

export function renderResumePage(): { html: string; nonce: string } {
  return editor('/resume', 'Your details', 'JobPilot fills forms and tailors answers from your resume and your confirmed facts.', `<section aria-labelledby="contact-title"><h2 id="contact-title">Contact</h2><div class="form-grid">
<div><label for="b-name">Full name</label><input id="b-name" maxlength="200" autocomplete="name"></div>
<div><label for="b-label">Headline</label><input id="b-label" maxlength="200" placeholder="e.g. Backend Engineer"></div>
<div><label for="b-email">Email</label><input id="b-email" type="email" maxlength="200" autocomplete="email"></div>
<div><label for="b-phone">Phone</label><input id="b-phone" maxlength="40" autocomplete="tel"></div>
<div><label for="b-city">City</label><input id="b-city" maxlength="200" autocomplete="address-level2"></div>
<div><label for="b-country">Country code</label><input id="b-country" maxlength="2" placeholder="NG"></div></div></section>
<section aria-labelledby="work-where-title"><h2 id="work-where-title">Jobs you want</h2><label for="work-where">Remote or local?</label>
<select id="work-where" aria-describedby="work-where-help" disabled><option value="">Both</option><option value="REMOTE">Remote only</option><option value="LOCAL">Local only</option></select><p id="work-where-help" class="muted"></p></section>
<section aria-labelledby="about-title"><h2 id="about-title">Links and summary</h2><div class="form-grid">
<div><label for="b-linkedin">LinkedIn URL</label><input id="b-linkedin" type="url" maxlength="1000"></div>
<div><label for="b-github">GitHub URL</label><input id="b-github" type="url" maxlength="1000"></div>
<div><label for="b-url">Website</label><input id="b-url" type="url" maxlength="1000"></div>
<div class="wide"><label for="b-summary">Summary</label><textarea id="b-summary" rows="4" maxlength="4000"></textarea></div></div></section>`);
}

export function renderResumeExperiencePage(): { html: string; nonce: string } {
  return editor('/resume/experience', 'Experience', 'Your jobs and education. Open one to change it.',
    entries('work', 'Work history', 'Add a job') + entries('education', 'Education', 'Add education'));
}

export function renderResumeSkillsPage(): { html: string; nonce: string } {
  return editor('/resume/skills', 'Skills', 'Skills, projects, certificates and languages. JobPilot matches jobs against these.',
    `<section><h2 id="skills-heading">Skills</h2><p class="muted" id="skills-hint">One per line, e.g. <code>Backend: TypeScript, Postgres</code></p><textarea id="skills" rows="5" maxlength="8000" aria-labelledby="skills-heading" aria-describedby="skills-hint"></textarea></section>`
    + entries('projects', 'Projects', 'Add a project') + entries('certificates', 'Certificates', 'Add a certificate') + entries('languages', 'Languages', 'Add a language'));
}

export function renderResumeCvPage(): { html: string; nonce: string } {
  return resumePage('/resume/cv', 'CV files', 'The files JobPilot attaches to applications, and a quick way to fill your resume.', `<section id="cv-files" aria-labelledby="cv-files-heading"><h2 id="cv-files-heading">Upload a CV</h2>
<p class="muted" id="cv-files-hint">Upload your CV as a PDF, Word (.docx) or older Word (.doc) file, up to 5 MB. Word files are turned into a PDF, and the PDF is what JobPilot attaches to your applications, so the layout looks the same on every job site. Files are scanned for viruses first.</p>
<label for="cv-file">CV file</label><input id="cv-file" type="file" accept=".pdf,.docx,.doc,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword" aria-describedby="cv-files-hint">
<button id="cv-upload" type="button">Upload CV</button>
<p id="cv-status" role="status" aria-live="polite"></p>
<ul id="cv-list" class="agent-list"></ul></section>
<section id="cv-import" hidden aria-labelledby="cv-import-heading"><h2 id="cv-import-heading">Fill your resume from <span id="cv-import-name"></span></h2>
<p class="muted" id="cv-import-how">JobPilot read your CV with simple rules (no AI, nothing leaves this server). Check each section: CVs with columns, tables or icons are read less reliably. Nothing is saved until you press Apply.</p>
<p id="cv-import-ai" hidden><button id="cv-import-ai-button" type="button" class="secondary" aria-describedby="cv-import-ai-note">Read it again with AI</button> <span id="cv-import-ai-note" class="muted">Sends your CV's text to your AI provider to read it. Only text found in your CV is kept.</span></p>
<p id="cv-import-warning" role="note" hidden></p>
<details id="cv-import-left" hidden><summary>Lines not imported</summary><p class="muted">Copy anything you need into your resume after applying.</p><ul id="cv-import-left-list"></ul></details>
<div id="cv-import-sections"></div>
<p><button id="cv-import-apply" type="button">Apply to my resume</button> <button id="cv-import-cancel" type="button" class="secondary">Cancel</button></p><p id="cv-import-note" role="status"></p></section>
<section aria-labelledby="json-title"><h2 id="json-title">Copy of your resume</h2>
<p class="muted">Your resume as a JSON Resume file (jsonresume.org), to keep or to use elsewhere.</p>
<a id="download" class="button quiet" href="/api/v1/resume/export" download>Download JSON</a>
<details><summary>Replace it with a JSON Resume</summary><label for="import-json">JSON Resume document</label><textarea id="import-json" rows="8" maxlength="200000"></textarea>
<button id="import" type="button">Replace my resume</button><p id="import-note" role="status"></p></details></section>`, filesScript);
}

export function renderResumeProfilesPage(): { html: string; nonce: string } {
  return resumePage('/resume/profiles', 'Profiles', 'A profile picks the facts and CV JobPilot uses for one kind of job. You choose a profile on each job.', `<section aria-labelledby="new-profile-title"><h2 id="new-profile-title">New profile</h2>
<label for="profile-name">Name</label><input id="profile-name" maxlength="80" placeholder="e.g. Backend Engineer">
<button id="profile-create" type="button">Create profile</button><p id="profile-status" role="status"></p></section>
<section aria-labelledby="profiles-title"><h2 id="profiles-title">Your profiles</h2><div id="profiles"></div></section>`, profilesScript);
}
