/** Structured resume editor page. */
import { clientScript, page } from './layout.ts';

const script = clientScript('resume.client.ts');

/** Structured resume editor (JSON Resume). All data is loaded and saved through the authenticated API. */
export function renderResumePage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Resume</div><h1>Your structured resume</h1>
<p class="muted">JobPilot fills forms and tailors answers from this resume and your confirmed facts. It never stores your logins for job sites.</p>
<div id="status" role="status" aria-live="polite">Loading…</div>
<form id="resume-form" hidden>
<h2>Basics</h2>
<label for="b-name">Full name</label><input id="b-name" maxlength="200" autocomplete="name">
<label for="b-label">Headline</label><input id="b-label" maxlength="200" placeholder="e.g. Backend Engineer">
<label for="b-email">Email</label><input id="b-email" type="email" maxlength="200" autocomplete="email">
<label for="b-phone">Phone</label><input id="b-phone" maxlength="40" autocomplete="tel">
<label for="b-city">City</label><input id="b-city" maxlength="200" autocomplete="address-level2">
<label for="b-country">Country code</label><input id="b-country" maxlength="2" placeholder="NG">
<label for="b-linkedin">LinkedIn URL</label><input id="b-linkedin" type="url" maxlength="1000">
<label for="b-github">GitHub URL</label><input id="b-github" type="url" maxlength="1000">
<label for="b-url">Website</label><input id="b-url" type="url" maxlength="1000">
<label for="b-summary">Summary</label><textarea id="b-summary" rows="4" maxlength="4000"></textarea>
<h2>Work history</h2><div id="work"></div><button id="add-work" type="button">Add a job</button>
<h2>Education</h2><div id="education"></div><button id="add-education" type="button">Add education</button>
<h2 id="skills-heading">Skills</h2><p class="muted" id="skills-hint">One per line, e.g. <code>Backend: TypeScript, Postgres</code></p><textarea id="skills" rows="5" maxlength="8000" aria-labelledby="skills-heading" aria-describedby="skills-hint"></textarea>
<h2>Projects</h2><div id="projects"></div><button id="add-projects" type="button">Add a project</button>
<h2>Certificates</h2><div id="certificates"></div><button id="add-certificates" type="button">Add a certificate</button>
<h2>Languages</h2><div id="languages"></div><button id="add-languages" type="button">Add a language</button>
<p><button id="save" type="submit">Save resume</button> <a id="download" class="button" href="/api/v1/resume/export" download>Download JSON</a></p>
</form>
<section id="cv-files" aria-labelledby="cv-files-heading"><h2 id="cv-files-heading">Your CV files</h2>
<p class="muted" id="cv-files-hint">Upload your CV as a PDF, Word (.docx) or older Word (.doc) file, up to 5 MB. Word files are turned into a PDF, and the PDF is what JobPilot attaches to your applications, so the layout looks the same on every job site. Files are scanned for viruses first.</p>
<label for="cv-file">CV file</label><input id="cv-file" type="file" accept=".pdf,.docx,.doc,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword" aria-describedby="cv-files-hint">
<p><button id="cv-upload" type="button">Upload CV</button></p>
<p id="cv-status" role="status" aria-live="polite"></p>
<ul id="cv-list"></ul>
<section id="cv-import" hidden aria-labelledby="cv-import-heading"><h3 id="cv-import-heading">Fill your resume from <span id="cv-import-name"></span></h3>
<p class="muted" id="cv-import-how">JobPilot read your CV with simple rules (no AI, nothing leaves this server). Check each section: CVs with columns, tables or icons are read less reliably. Nothing is saved until you press Apply.</p>
<p id="cv-import-ai" hidden><button id="cv-import-ai-button" type="button" class="secondary" aria-describedby="cv-import-ai-note">Read it again with AI</button> <span id="cv-import-ai-note" class="muted">Sends your CV's text to your AI provider to read it. Only text found in your CV is kept.</span></p>
<p id="cv-import-warning" role="note" hidden></p>
<details id="cv-import-left" hidden><summary>Lines not imported</summary><p class="muted">Copy anything you need into the editor after applying.</p><ul id="cv-import-left-list"></ul></details>
<div id="cv-import-sections"></div>
<p><button id="cv-import-apply" type="button">Apply to my resume</button> <button id="cv-import-cancel" type="button" class="secondary">Cancel</button></p></section></section>
<details><summary>Import JSON Resume</summary><p class="muted">Paste a JSON Resume document (jsonresume.org). It replaces the form above; save to keep it.</p>
<textarea id="import-json" rows="8" maxlength="200000"></textarea><button id="import" type="button">Load into the form</button></details>
<p><a href="/dashboard">Dashboard</a> · <a href="/account">Account and billing</a> · <a href="/launch">Analyse a job</a></p>`;
  return page(body, script, 'Resume', '/resume');
}
