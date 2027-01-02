/**
 * Opportunities page (/opportunities, docs/features/opportunities.md): scholarships, grants and fellowships that are
 * open now, a checklist for each, and a form to add one from its official page. The page's own settings (types,
 * fee-free only, how early to warn) live here, not under Settings: they change what you see, not your account.
 */
import { clientScript, page } from './layout.ts';
import { frame } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('opportunities.client.ts');

const kindBox = (value: string, label: string) => `<label class="check"><input type="checkbox" name="kind" value="${value}" checked> ${label}</label>`;

export function renderOpportunitiesPage(): { html: string; nonce: string } {
  return page(frame('Opportunities', 'Scholarships, grants and fellowships that are open now. You write every application yourself.', `<section class="panel notice" aria-labelledby="own-words-title"><h2 id="own-words-title">Your application, your words</h2>
<p>Many programs reject applications written with AI, so JobPilot never drafts, rewrites or fills them. It finds open programs, tracks deadlines and lists what each one asks for. Each listing shows what the program says about AI. If it says nothing, assume it’s not allowed.</p></section>
<section class="panel" aria-labelledby="filters-title"><h2 id="filters-title" class="visually-hidden">Filters</h2><form id="filters" role="search">
<div><label for="opp-search">Search</label><input id="opp-search" name="q" type="search" maxlength="100" autocomplete="off" placeholder="Program, provider or country"></div>
<fieldset><legend>Types</legend>${kindBox('SCHOLARSHIP', 'Scholarships')}${kindBox('GRANT', 'Grants')}${kindBox('FELLOWSHIP', 'Fellowships')}</fieldset>
<div><label for="opp-within">Closing</label><select id="opp-within" name="within"><option value="">Any time</option><option value="7">Within 7 days</option><option value="30">Within 30 days</option><option value="90">Within 90 days</option></select></div>
<fieldset><legend>Show</legend><label class="check"><input id="opp-no-fee" type="checkbox"> No application fee</label><label class="check"><input id="opp-saved" type="checkbox"> Saved only</label></fieldset>
</form><p class="list-state"><span id="opp-count" role="status"></span> <button id="opp-save-prefs" type="button" class="link">Make these my defaults</button> <span id="prefs-note" role="status" class="muted"></span></p>
<p class="warn-row"><label for="opp-warn">Warn me</label> <select id="opp-warn"><option value="7">7 days before</option><option value="14" selected>14 days before</option><option value="30">30 days before</option></select> <span class="muted">a deadline, on the Overview’s Closing soon card.</span></p></section>
<ol id="opp-list" class="opportunity-list"></ol>
<p id="opp-empty" class="empty" hidden>Nothing open matches these filters. Add a program from its official page below.</p>
<section id="add" aria-labelledby="add-title"><h2 id="add-title">Add a program</h2>
<p class="muted">Paste the official program page (the funder’s or university’s own site). JobPilot reads the deadline, fee, requirements and AI rules from it, and you check them before saving. A program you add is visible only to you.</p>
<form id="read-form" class="paste"><label for="read-url" class="visually-hidden">Official program page</label><input id="read-url" type="url" inputmode="url" maxlength="2048" placeholder="https://funder.org/scholarship" required><button type="submit">Read page</button></form>
<p id="read-note" role="status" class="muted"></p>
<form id="add-form" hidden>
<p id="add-missing" class="notice" hidden></p>
<div class="grid-2"><div><label for="add-title-input">Program name</label><input id="add-title-input" name="title" maxlength="200" required></div>
<div><label for="add-provider">Run by</label><input id="add-provider" name="provider" maxlength="200" required></div>
<div><label for="add-kind">Type</label><select id="add-kind" name="kind"><option value="SCHOLARSHIP">Scholarship</option><option value="GRANT">Grant</option><option value="FELLOWSHIP">Fellowship</option></select></div>
<div><label for="add-level">Level</label><select id="add-level" name="level"><option value="ANY">Any or not stated</option><option value="UNDERGRADUATE">Undergraduate</option><option value="MASTERS">Master’s</option><option value="PHD">PhD</option><option value="POSTDOC">Postdoctoral</option><option value="PROFESSIONAL">Professionals</option></select></div>
<div><label for="add-deadline">Deadline</label><input id="add-deadline" name="deadline" type="date"><label class="check"><input id="add-rolling" type="checkbox"> No fixed deadline (rolling)</label></div>
<div><label for="add-amount">Funding</label><input id="add-amount" name="amount" maxlength="200" placeholder="Fully funded, or up to $10,000"></div>
<div><label for="add-countries">Who can apply</label><input id="add-countries" name="countries" maxlength="300" placeholder="e.g. Nigerian citizens, Sub-Saharan Africa"></div>
<div><label for="add-fee">Application fee</label><select id="add-fee" name="applicationFee"><option value="UNKNOWN">Not stated</option><option value="NONE">No fee</option><option value="FEE">There is a fee</option></select></div>
<div><label for="add-ai">What it says about AI</label><select id="add-ai" name="aiPolicy"><option value="NOT_STATED">Nothing stated</option><option value="BANNED">AI-written text not allowed</option><option value="DISCLOSE">Allowed if you say so</option><option value="ALLOWED">Allowed</option></select></div></div>
<div><label for="add-requirements">What you need to send <span class="muted">(one per line)</span></label><textarea id="add-requirements" rows="4" maxlength="2400"></textarea></div>
<div><label for="add-summary">Summary</label><textarea id="add-summary" rows="3" maxlength="2000"></textarea></div>
<label id="add-share-row" class="check" hidden><input id="add-share" type="checkbox"> Share with everyone (admins)</label>
<p class="actions"><button id="add-save" type="submit">Save program</button> <button id="add-cancel" type="button" class="secondary">Cancel</button> <span id="add-note" role="status" class="muted"></span></p>
</form></section>`, 'cards'), script, 'Opportunities', '/opportunities');
}
