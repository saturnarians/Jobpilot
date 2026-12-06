// Injected into the page the user is looking at, only after they click "Fill" in the side panel.
// It fills empty, visible fields and never submits: the user checks every field and submits themselves.

// `var` and function declarations: the file is injected again on every click, and `const` would throw on redeclaration.
// A label naming one of these is about someone or something else ("First name", "Company phone", "Referee email").
var JOBPILOT_QUALIFIERS = ['first', 'last', 'middle', 'given', 'family', 'company', 'employer', 'reference', 'referee', 'emergency', 'manager', 'confirm'];

function jobpilotWords(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// Labels also split camelCase ids ("coverLetter"), keeping the whole word too ("LinkedIn" stays "linkedin").
// HTML autocomplete tokens "given-name"/"family-name" are the applicant's own first/last name (same as field-plan.ts).
function jobpilotAutocomplete(text) {
  return String(text || '').replace(/\bgiven[-_ ]name\b/gi, 'first name').replace(/\bfamily[-_ ]name\b/gi, 'last name').replace(/\badditional[-_ ]name\b/gi, 'middle name').replace(/\blegal[-_ ]name\b/gi, 'full legal name');
}

function jobpilotLabelWords(text) {
  var label = jobpilotAutocomplete(text);
  return jobpilotWords(label).concat(jobpilotWords(label.replace(/([a-z])([A-Z])/g, '$1 $2')));
}

/** The field whose key words all appear in the label; the most specific key wins. */
function jobpilotMatch(labelText, fields) {
  var label = jobpilotLabelWords(labelText);
  var best = null; var bestSize = 0;
  for (var i = 0; i < fields.length; i++) {
    var key = jobpilotWords(fields[i].key);
    if (!key.length || !key.every(function (word) { return label.includes(word); })) continue;
    if (label.some(function (word) { return JOBPILOT_QUALIFIERS.includes(word) && !key.includes(word); })) continue;
    if (key.length > bestSize) { best = fields[i]; bestSize = key.length; }
  }
  return best;
}

function jobpilotLabelOf(element) {
  var parts = [];
  // A wrapping <label> also contains the field's own text (a select's option names); drop it.
  for (var label of element.labels || []) parts.push(label.innerText.replace(element.innerText || '', ''));
  var labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) for (var id of labelledBy.split(/\s+/)) parts.push(document.getElementById(id)?.innerText || '');
  // Workday names its fields with data-automation-id ("legalNameSection_firstName"), split into words below.
  parts.push(element.getAttribute('aria-label'), element.getAttribute('placeholder'), element.getAttribute('autocomplete'), element.name, element.id,
    element.getAttribute('data-automation-id'));
  return parts.filter(Boolean).join(' ');
}

/** Workday career sites: <tenant>.wdN.myworkdayjobs.com and wdN.myworkdaysite.com. */
function jobpilotIsWorkdayHost(hostname) { return /(^|\.)myworkday(jobs|site)\.com$/i.test(String(hostname || '')); }

function jobpilotVisible(element) { return Boolean(element.getClientRects().length); }

/**
 * Pages JobPilot never fills, whatever facts match:
 * - sign-in and create-account pages (a visible password field): your login is yours to type;
 * - equal-opportunity steps (Workday "Voluntary Disclosures", "Self Identify"): those answers are always yours.
 */
function jobpilotPageGuard() {
  var password = [...document.querySelectorAll('input[type=password]')].some(jobpilotVisible);
  if (password) return 'SIGN_IN';
  var markers = [...document.querySelectorAll('[data-automation-id]')].map(function (node) { return node.getAttribute('data-automation-id') || ''; });
  if (markers.some(function (id) { return /voluntaryDisclosures|selfIdentif|disabilityStatus|veteranStatus/i.test(id); })) return 'EQUAL_OPPORTUNITY';
  var headings = [...document.querySelectorAll('h1, h2, h3, [data-automation-id="pageHeader"]')].filter(jobpilotVisible).map(function (node) { return node.innerText || ''; }).join(' ');
  if (/voluntary disclosures?|self[- ]identif|equal (employment )?opportunity/i.test(headings)) return 'EQUAL_OPPORTUNITY';
  return null;
}

/** Workday's own controls that are not plain inputs (dropdown buttons, date pickers): left for the user, but counted. */
function jobpilotCustomControlsLeft() {
  return [...document.querySelectorAll('button[aria-haspopup="listbox"], [data-automation-id="dateSectionMonth-input"], [data-automation-id="multiselectInputContainer"]')]
    .filter(jobpilotVisible).filter(function (node) { var text = (node.innerText || node.value || '').trim(); return !text || /^select one$/i.test(text); }).length;
}

/** An HTTPS frame from another site: the browser hides its form from this page, but it can open in its own tab. */
function jobpilotIsEmbeddedForm(src, pageOrigin) {
  try { var url = new URL(src); return url.protocol === 'https:' && url.origin !== pageOrigin && !url.username && !url.password; }
  catch (error) { return false; }
}

function jobpilotFill(fields) {
  var workday = jobpilotIsWorkdayHost(location.hostname);
  var guard = jobpilotPageGuard();
  if (guard) return { origin: location.origin, filled: [], embeddedForms: [], skipped: guard, workday: workday, needsYou: 0 };
  var filled = [];
  var skipTypes = ['hidden', 'password', 'file', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio'];
  for (var element of document.querySelectorAll('input, textarea, select')) {
    if (element.disabled || element.readOnly || skipTypes.includes(element.type) || !element.getClientRects().length) continue;
    if (element.value) continue; // never overwrite what the user or the site already entered
    var label = jobpilotLabelOf(element);
    var field = jobpilotMatch(label, fields);
    if (!field) continue;
    var value = field.value;
    if (element.tagName === 'SELECT') {
      var option = [...element.options].find(function (item) { return item.text.trim().toLowerCase() === value.trim().toLowerCase(); });
      if (!option) continue;
      value = option.value;
    }
    // Use the native setter so frameworks that track input state (React, Vue) see the change.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    // Workday (and some other React forms) commit a value when the field loses focus.
    element.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
    element.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    filled.push({ label: label.slice(0, 80), key: field.key });
  }
  // Small frames are ads, chat widgets or trackers, not application forms.
  var embedded = [...document.querySelectorAll('iframe')]
    .filter(function (frame) { var box = frame.getBoundingClientRect(); return box.width >= 300 && box.height >= 200 && jobpilotIsEmbeddedForm(frame.src, location.origin); })
    .map(function (frame) { return frame.src; });
  return { origin: location.origin, filled: filled, embeddedForms: [...new Set(embedded)].slice(0, 3), skipped: null, workday: workday,
    needsYou: workday ? jobpilotCustomControlsLeft() : 0 };
}
