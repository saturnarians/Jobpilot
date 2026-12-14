// Injected into the page the user is looking at, only after they click "Apply with JobPilot" in the side panel.
// It fills empty, visible fields and chooses answers the user saved (options, radio buttons, yes/no buttons).
// Buttons on the employer's page are pressed only by jobpilotPress: Next during "Fill and continue" (one clear Next
// button, nothing required left empty), and Submit only when the user taps Submit in the JobPilot panel.

// `var` and function declarations: the file is injected again on every click, and `const` would throw on redeclaration.
// A label naming one of these is about someone or something else ("First name", "Company phone", "Referee email").
var JOBPILOT_QUALIFIERS = ['first', 'last', 'middle', 'given', 'family', 'company', 'employer', 'reference', 'referee', 'emergency', 'manager', 'confirm'];

function jobpilotWords(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// Labels also split camelCase ids ("coverLetter"), keeping the whole word too ("LinkedIn" stays "linkedin").
// HTML autocomplete tokens "given-name"/"family-name" are the applicant's own first/last name (same as field-plan.ts).
function jobpilotAutocomplete(text) {
  return String(text || '').replace(/\bgiven[-_ ]name\b/gi, 'first name').replace(/\bfamily[-_ ]name\b/gi, 'last name').replace(/\badditional[-_ ]name\b/gi, 'middle name').replace(/\blegal[-_ ]name\b/gi, 'full legal name')
    .replace(/_systemfield_name\b|^\s*(?:your )?name(?=\s*(?:$|[*✱:(]|name\b|type\b|enter\b))/gi, 'full name');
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
    // "Can you work here without sponsorship?" turns the general answer upside down (TURNED_AROUND in answers.ts).
    if (key.length < 4 && /sponsor|authori[sz]ed/.test(fields[i].key) && /\b(without|not (need|requir\w*)|no need|don'?t (need|require))\b/i.test(labelText)) continue;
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
 * - equal-opportunity steps (Workday "Voluntary Disclosures", "Self Identify"): filled only from answers the user
 *   saved and allowed (the server sends them only with the sensitive-answers setting on); see jobpilotBlockingGuard.
 */
/** Saved equal-opportunity answers the server sent (only with the user's sensitive-answers setting on). */
var JOBPILOT_EEO_KEYS = ['gender', 'ethnicity', 'veteran', 'disability'];
function jobpilotHasEeoAnswers(fields) {
  return (fields || []).some(function (field) { return JOBPILOT_EEO_KEYS.includes(String(field.key || '').toLowerCase()) && String(field.value || '').trim(); });
}
/**
 * The guard that stops this fill. An equal-opportunity page is filled only when the server said the user's
 * sensitive-answers setting is on (options.eeo, from quick-fill's sensitiveAnswers) and sent their saved answers:
 * a field merely named "gender" never unlocks it.
 */
function jobpilotBlockingGuard(fields, options) {
  var guard = jobpilotPageGuard();
  return guard === 'EQUAL_OPPORTUNITY' && options && options.eeo === true && jobpilotHasEeoAnswers(fields) ? null : guard;
}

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

// Same list as SENSITIVE_QUESTION in packages/matching/src/matching.ts: these answers are always the user's.
var JOBPILOT_SENSITIVE = /salary|compensation|\bpay\b|\brate\b|visa|sponsor|right to work|\bpermit\b|(authori[sz]ed|eligible|authori[sz]ation) to work|citizen|nationality|disab|gender|\bsex\b|race|ethnic|religio|\bage\b|date of birth|criminal|convict|health|medical|pregnan|marital|\bunion\b|veteran/i;
var JOBPILOT_QUESTION_START = /^(why|what|how|describe|tell us|tell me|explain|share|give an example|walk us|in a few|briefly|please (describe|tell|explain|share)|anything else|is there anything)\b/i;
var JOBPILOT_SKIP_TYPES = ['hidden', 'password', 'file', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio'];

/** What a person reads next to the field (labels, aria, placeholder), without ids or names. */
function jobpilotQuestionText(element) {
  var parts = [];
  for (var label of element.labels || []) parts.push(label.innerText.replace(element.innerText || '', ''));
  var labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) for (var id of labelledBy.split(/\s+/)) parts.push(document.getElementById(id)?.innerText || '');
  if (!parts.join('').trim()) parts.push(element.getAttribute('aria-label') || '', element.getAttribute('placeholder') || '');
  return parts.join(' ').replace(/\s+/g, ' ').replace(/[*\s]+$/, '').trim();
}

/** An open-ended question an AI draft could answer (same rule as isOpenQuestion in prefill-rehearsal.ts). */
function jobpilotIsOpenQuestion(text, tagName, type) {
  var label = String(text || '').trim();
  if (label.length < 12 || label.length > 500 || JOBPILOT_SENSITIVE.test(label)) return false;
  if (String(tagName).toUpperCase() === 'TEXTAREA') return true;
  return String(tagName).toUpperCase() === 'INPUT' && (!type || type === 'text') && (label.endsWith('?') || JOBPILOT_QUESTION_START.test(label));
}

function jobpilotFillable(element) {
  return !element.disabled && !element.readOnly && !JOBPILOT_SKIP_TYPES.includes(element.type) && jobpilotVisible(element);
}

function jobpilotSetValue(element, value) {
  // Use the native setter so frameworks that track input state (React, Vue) see the change.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
  // Workday (and some other React forms) commit a value when the field loses focus.
  element.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
  element.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
}

/** Read-only look at this frame: how many empty fields it has and whether it shows a job posting. Changes nothing. */
function jobpilotProbe() {
  var fields = [...document.querySelectorAll('input, textarea, select')].filter(function (element) { return jobpilotFillable(element) && !element.value; }).length;
  var posting = [...document.querySelectorAll('script[type="application/ld+json"]')].some(function (script) { return /"jobposting"/i.test(script.textContent || ''); });
  return { origin: location.origin, emptyFields: fields, jobPosting: posting, guard: jobpilotPageGuard(), workday: jobpilotIsWorkdayHost(location.hostname) };
}

function jobpilotFill(fields, options) {
  var workday = jobpilotIsWorkdayHost(location.hostname);
  var guard = jobpilotBlockingGuard(fields, options);
  // Fields still empty after this pass, kept by index so drafts can be filled into exactly these elements.
  window.jobpilotPending = [];
  if (guard) return { origin: location.origin, filled: [], embeddedForms: [], skipped: guard, workday: workday, needsYou: 0, left: [] };
  var filled = [];
  var left = [];
  for (var element of document.querySelectorAll('input, textarea, select')) {
    if (!jobpilotFillable(element) || jobpilotIsMenu(element)) continue; // menus keep nothing that is only typed: see jobpilotChoose
    if (element.value) continue; // never overwrite what the user or the site already entered
    var label = jobpilotLabelOf(element);
    var field = jobpilotMatch(label, fields);
    if (!field) {
      var question = jobpilotQuestionText(element);
      window.jobpilotPending.push(element);
      left.push({ i: window.jobpilotPending.length - 1, label: (question || label).slice(0, 500),
        open: jobpilotIsOpenQuestion(question, element.tagName, element.type),
        required: Boolean(element.required || element.getAttribute('aria-required') === 'true') });
      continue;
    }
    var value = field.value;
    if (element.tagName === 'SELECT') {
      var option = element.options[jobpilotPick([...element.options].map(function (item) { return item.text; }), value)];
      if (!option) continue;
      value = option.value;
    }
    jobpilotSetValue(element, value);
    filled.push({ label: label.slice(0, 80), key: field.key });
  }
  // Small frames are ads, chat widgets or trackers, not application forms.
  var embedded = [...document.querySelectorAll('iframe')]
    .filter(function (frame) { var box = frame.getBoundingClientRect(); return box.width >= 300 && box.height >= 200 && jobpilotIsEmbeddedForm(frame.src, location.origin); })
    .map(function (frame) { return frame.src; });
  return { origin: location.origin, filled: filled, embeddedForms: [...new Set(embedded)].slice(0, 3), skipped: null, workday: workday,
    needsYou: workday ? jobpilotCustomControlsLeft() : 0, left: left.slice(0, 40) };
}

// ---- Option meanings: a copy of packages/browser-prefill/src/option-meanings.ts (tests/option-meanings.test.ts
// runs both on the same cases). "Full-time" = "Full time"; "Nigeria" = "NG"; "Remote" = "Work from home".
var JOBPILOT_MEANING_GROUPS = {
  employment: {
    'full-time': ['full time', 'fulltime'],
    'part-time': ['part time', 'parttime'],
    contract: ['contract', 'contractor', 'contracting', 'freelance', 'freelancer', 'fixed term', 'temporary'],
    internship: ['internship', 'intern', 'trainee'],
  },
  workplace: {
    remote: ['remote', 'fully remote', 'remote first', '100 remote', 'work from home', 'wfh', 'home based', 'distributed'],
    hybrid: ['hybrid', 'partly remote', 'partially remote', 'part remote'],
    onsite: ['on site', 'onsite', 'in office', 'office based', 'in person', 'on premises'],
  },
  reach: {
    worldwide: ['worldwide', 'global', 'anywhere', 'any location', 'international'],
    local: ['local', 'local only', 'local candidates'],
  },
};
var JOBPILOT_COUNTRY_ALIASES = {
  usa: 'US', 'united states of america': 'US', america: 'US', 'u s a': 'US', 'u s': 'US',
  uk: 'GB', 'great britain': 'GB', britain: 'GB', 'united kingdom of great britain and northern ireland': 'GB',
  uae: 'AE', holland: 'NL', 'the netherlands': 'NL', 'czech republic': 'CZ', turkey: 'TR', 'ivory coast': 'CI',
  'cote d ivoire': 'CI', 'korea republic of': 'KR', 'republic of korea': 'KR', 'russian federation': 'RU', 'viet nam': 'VN',
  'democratic republic of the congo': 'CD', 'dr congo': 'CD', 'republic of the congo': 'CG', 'iran islamic republic of': 'IR',
  'syrian arab republic': 'SY', 'lao people s democratic republic': 'LA', 'tanzania united republic of': 'TZ',
  'united republic of tanzania': 'TZ', 'bolivia plurinational state of': 'BO', 'venezuela bolivarian republic of': 'VE',
  macedonia: 'MK', burma: 'MM', myanmar: 'MM', swaziland: 'SZ', 'cabo verde': 'CV', palestine: 'PS', 'hong kong': 'HK',
  macau: 'MO', macao: 'MO', 'federal republic of nigeria': 'NG',
};
function jobpilotMeaningText(text) {
  return String(text == null ? '' : text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s\+\d[\d -]*$/, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function jobpilotMeanings(text) {
  var rest = ' ' + jobpilotMeaningText(text) + ' ';
  var out = {};
  if (/ (no|not|non) /.test(rest)) return out;
  var phrases = [];
  Object.keys(JOBPILOT_MEANING_GROUPS).forEach(function (kind) {
    Object.keys(JOBPILOT_MEANING_GROUPS[kind]).forEach(function (group) {
      JOBPILOT_MEANING_GROUPS[kind][group].forEach(function (phrase) { phrases.push({ kind: kind, group: group, phrase: phrase }); });
    });
  });
  phrases.sort(function (a, b) { return b.phrase.length - a.phrase.length; });
  var found = {};
  phrases.forEach(function (item) {
    if (rest.indexOf(' ' + item.phrase + ' ') < 0) return;
    rest = rest.split(' ' + item.phrase + ' ').join(' # ');
    (found[item.kind] = found[item.kind] || {})[item.group] = true;
  });
  if (found.workplace && found.workplace.hybrid) found.workplace = { hybrid: true };
  Object.keys(found).forEach(function (kind) { var groups = Object.keys(found[kind]); if (groups.length === 1) out[kind] = groups[0]; });
  return out;
}
var jobpilotCountryIndex = null;
function jobpilotCountryOf(text) {
  if (!jobpilotCountryIndex) {
    var index = {};
    var names = new Intl.DisplayNames('en', { type: 'region' });
    for (var a = 65; a <= 90; a++) for (var b = 65; b <= 90; b++) {
      var code = String.fromCharCode(a, b), name;
      try { name = names.of(code); } catch (error) { name = undefined; }
      if (!name || name === code) continue;
      index[code] = code;
      index[jobpilotMeaningText(name)] = code;
      var short = jobpilotMeaningText(name.replace(/\s*[(-].*$/, ''));
      if (short && !(short in index)) index[short] = code;
    }
    Object.keys(JOBPILOT_COUNTRY_ALIASES).forEach(function (alias) { index[alias] = JOBPILOT_COUNTRY_ALIASES[alias]; });
    delete index.congo;
    jobpilotCountryIndex = index;
  }
  var raw = String(text == null ? '' : text).trim().replace(/\s\+\d[\d -]*$/, '');
  if (/^[A-Z]{2}$/.test(raw)) return Object.prototype.hasOwnProperty.call(jobpilotCountryIndex, raw) ? raw : null;
  var key = jobpilotMeaningText(raw);
  return key.length > 2 && Object.prototype.hasOwnProperty.call(jobpilotCountryIndex, key) ? jobpilotCountryIndex[key] : null;
}
function jobpilotSameMeaning(option, answer) {
  var country = jobpilotCountryOf(answer);
  if (country) return jobpilotCountryOf(option) === country;
  var want = jobpilotMeanings(answer);
  var kinds = Object.keys(want);
  if (!kinds.length) return false;
  var have = jobpilotMeanings(option);
  var shared = kinds.filter(function (kind) { return kind in have; });
  return shared.length > 0 && shared.every(function (kind) { return have[kind] === want[kind]; });
}

/** A dropdown that keeps only an option chosen from its list. */
function jobpilotIsMenu(element) { return element.getAttribute('role') === 'combobox' && element.tagName !== 'SELECT' || element.getAttribute('aria-haspopup') === 'listbox'; }

/** The one option that fits the answer, or -1 (same rules as pickOption in stagehand-options.ts). */
function jobpilotPick(options, answer) {
  var norm = function (text) { return String(text || '').replace(/\s+/g, ' ').trim().replace(/ \+\d[\d -]*$/, '').toLowerCase(); };
  var want = norm(answer);
  var only = function (fits) { var found = []; options.forEach(function (option, i) { if (fits(norm(option))) found.push(i); }); return found.length === 1 ? found[0] : -1; };
  var exact = only(function (option) { return option === want; });
  if (exact >= 0) return exact;
  if (want === 'yes' || want === 'no') return only(function (option) { return new RegExp('^' + want + '\\b').test(option); });
  var matches = [];
  options.forEach(function (option, i) { if (jobpilotSameMeaning(option, answer)) matches.push(i); });
  if (matches.length === 1) return matches[0];
  if (want.indexOf(',') < 0) return options.length === 1 && norm(options[0]).startsWith(want + ',') ? 0 : -1;
  // "Austin, United States" fits "Austin, Texas, United States" when no other Austin does.
  var ends = function (text) { var parts = text.split(',').map(function (part) { return part.trim(); }); return parts[0] + '|' + parts[parts.length - 1]; };
  return only(function (option) { return ends(option) === ends(want); });
}

/** The user's answer to exactly this question, else (never for a box to tick) the fact or default it asks for. */
function jobpilotAnswer(question, fields, tick) {
  var text = ' ' + jobpilotWords(question).join(' ') + ' ';
  var own = fields.filter(function (field) { var key = jobpilotWords(field.key).join(' '); return key.length >= 10 && key.split(' ').length > 2 && text.includes(' ' + key + ' '); })
    .sort(function (a, b) { return b.key.length - a.key.length; })[0];
  if (own) return own;
  if (tick || /\b(i|you) (hereby )?(agree|consent|acknowledge|confirm|accept|certify|understand|have read)\b/i.test(question)) return null;
  return jobpilotMatch(question, fields);
}

/** Questions answered by choosing: radio buttons, checkboxes and yes/no button pairs, one entry per question. */
function jobpilotChoiceGroups() {
  var groups = []; var seen = new Set();
  var textOf = function (choice) { return ([...(choice.labels || [])].map(function (label) { return label.innerText; }).join(' ') || choice.getAttribute('aria-label') || choice.innerText || choice.value || '').trim(); };
  var titleOf = function (box) {
    if (!box) return '';
    var title = box.querySelector('legend') || [...box.querySelectorAll('label')].find(function (label) { return !label.control && !label.querySelector('input'); });
    return ((title && title.innerText) || (box.getAttribute('aria-labelledby') || '').split(/\s+/).map(function (id) { return document.getElementById(id)?.innerText || ''; }).join(' ') || box.getAttribute('aria-label') || '').trim();
  };
  for (var box of document.querySelectorAll('[class*="application-form-field-entry"], fieldset, [role=group], [role=radiogroup]')) {
    var buttons = [...box.querySelectorAll('button')].filter(function (button) { return /^(yes|no)$/i.test(button.innerText.trim()); });
    if (buttons.length !== 2 || seen.has(buttons[0]) || !jobpilotVisible(box)) continue;
    buttons.concat([...box.querySelectorAll('input[type=checkbox]')]).forEach(function (one) { seen.add(one); });
    groups.push({ question: titleOf(box), choices: buttons, texts: buttons.map(textOf), tick: false, done: buttons.some(function (b) { return b.getAttribute('aria-pressed') === 'true' || /(^|[^a-z])_?(selected|active|checked)/i.test(b.className); }) });
  }
  for (var first of document.querySelectorAll('input[type=radio], input[type=checkbox]')) {
    if (seen.has(first) || first.disabled || !(jobpilotVisible(first) || [...(first.labels || [])].some(jobpilotVisible))) continue;
    var set = first.closest('fieldset, [role=radiogroup], [role=group]');
    var choices = first.name ? [...document.getElementsByName(first.name)].filter(function (peer) { return peer.type === first.type && peer.form === first.form && !peer.disabled; }) : [];
    if (choices.length < 2 && set && titleOf(set)) choices = [...set.querySelectorAll('input[type=' + first.type + ']')].filter(function (peer) { return !seen.has(peer); });
    if (!choices.length) choices = [first];
    choices.forEach(function (one) { seen.add(one); });
    var lone = choices.length === 1;
    groups.push({ question: lone ? (titleOf(set) + ' ' + textOf(first)).trim() : titleOf(set), choices: choices, texts: lone ? ['Yes'] : choices.map(textOf), tick: first.type === 'checkbox', done: choices.some(function (one) { return one.checked; }) });
  }
  return groups.filter(function (group) { return group.question; });
}

/**
 * Second pass, after jobpilotFill: chooses the user's answers where typing is not enough. Only unanswered questions,
 * only when exactly one option fits; everything else is left for the user. Returns what was chosen.
 */
async function jobpilotChoose(fields, options) {
  if (jobpilotBlockingGuard(fields, options)) return [];
  var done = [];
  for (var group of jobpilotChoiceGroups()) {
    var answer = group.done ? null : jobpilotAnswer(group.question, fields, group.tick);
    if (!answer) continue;
    var picks = (group.tick ? answer.value.split('\n') : [answer.value]).map(function (value) { return jobpilotPick(group.texts, value); });
    if (picks.includes(-1)) continue;
    picks.forEach(function (index) { group.choices[index].click(); });
    done.push({ label: group.question.slice(0, 80), key: answer.key });
  }
  var wait = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
  for (var menu of document.querySelectorAll('input[role=combobox], button[aria-haspopup=listbox], [role=combobox]:not(input):not(select)')) {
    var typed = menu.tagName === 'INPUT';
    if (!jobpilotVisible(menu) || menu.disabled || !menu.closest('form, [role=form], main')) continue;
    var widget = typed ? (menu.closest('[class*="control"]') || menu.parentElement) : menu;
    var shown = (menu.value || widget.innerText || '').trim();
    if (shown && !/^(-+|(please )?(select|choose)\b.*|start typing.*|search.*)$/i.test(shown)) continue;
    var question = jobpilotQuestionText(menu) || jobpilotLabelOf(menu);
    var fact = jobpilotAnswer(question, fields, false);
    if (!fact) continue;
    var before = new Set([...document.querySelectorAll('[role=option]')].filter(jobpilotVisible));
    menu.focus();
    // React selects open on mousedown, others on click.
    menu.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    menu.click();
    if (typed) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(menu, fact.value); menu.dispatchEvent(new Event('input', { bubbles: true })); }
    var chosen = null;
    for (var tries = 0; tries < 15 && !chosen; tries++) {
      await wait(200);
      var list = document.getElementById(menu.getAttribute('aria-controls') || menu.getAttribute('aria-owns') || '');
      var options = [...(list || document).querySelectorAll('[role=option]')].filter(function (option) { return jobpilotVisible(option) && (list || !before.has(option)); });
      chosen = options[jobpilotPick(options.map(function (option) { return option.innerText; }), fact.value)] || null;
    }
    if (chosen) { chosen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); chosen.click(); done.push({ label: question.slice(0, 80), key: fact.key }); }
    else if (typed) jobpilotSetValue(menu, '');
    else menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }
  return done;
}

/**
 * Types AI drafts into fields the last jobpilotFill left empty. Each draft is outlined so it stands out: the user
 * reads and edits it before submitting. A field the user has typed into since is left alone.
 */
function jobpilotFillDrafts(drafts) {
  var pending = window.jobpilotPending || [];
  var done = 0;
  for (var draft of drafts || []) {
    var element = pending[draft.i];
    if (!element || !element.isConnected || element.value || !jobpilotFillable(element) || typeof draft.value !== 'string' || !draft.value.trim()) continue;
    var limit = element.maxLength > 0 ? element.maxLength : element.tagName === 'TEXTAREA' ? 4000 : 500;
    jobpilotSetValue(element, draft.value.slice(0, limit));
    element.style.outline = '2px dashed #d97706';
    element.style.outlineOffset = '2px';
    element.title = 'Drafted by JobPilot AI from your confirmed facts. Read and edit it before you submit.';
    done++;
  }
  return done;
}

// ---- Fill and continue: Next, and Submit after the user's tap ---------------------------------------------------

var JOBPILOT_NEXT = /^(next|next step|next page|continue|save (and|&) continue|save (and|&) next|proceed|review|review (my |your )?application|continue to (review|next step))$/i;
var JOBPILOT_SUBMIT = /^(submit|submit (my |your |this )?application|send|send (my |your )?application|apply|apply now|complete|complete (my )?application|finish|finish application)$/i;
// Never pressed by JobPilot, whatever else the text says.
var JOBPILOT_NEVER = /\b(pay|purchase|buy|checkout|delete|remove|withdraw|sign ?in|sign ?up|log ?in|log ?out|register|create( an)? account|cancel|back|previous|upload|add another|apply with|linkedin|indeed|google|draft|save for later)\b/i;

function jobpilotButtonText(element) {
  return String(element.innerText || element.value || element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
}
function jobpilotButtons() {
  return [...document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')]
    .filter(function (element) { return jobpilotVisible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true'; });
}
/** "next", "submit", "unknown-submit" (a form's submit button with no readable text) or null. */
function jobpilotButtonKind(element) {
  var text = jobpilotButtonText(element);
  if (!text) return element.type === 'submit' ? 'unknown-submit' : null;
  if (text.length > 40 || JOBPILOT_NEVER.test(text)) return null;
  if (JOBPILOT_SUBMIT.test(text)) return 'submit';
  if (JOBPILOT_NEXT.test(text)) return 'next';
  return element.type === 'submit' && element.form ? 'unknown-submit' : null;
}

/** Required fields still empty on this page (labels), including Workday's dropdown buttons marked required. */
function jobpilotRequiredLeft() {
  var left = [];
  var required = function (element) { return element.required || element.getAttribute('aria-required') === 'true' || /\*\s*$/.test(jobpilotLabelOf(element)); };
  for (var element of document.querySelectorAll('input, textarea, select')) {
    if (!jobpilotFillable(element) || element.type === 'radio' || element.type === 'checkbox' || element.value || !required(element)) continue;
    left.push(jobpilotQuestionText(element) || element.name || 'a field');
  }
  for (var group of jobpilotChoiceGroups()) {
    var first = group.choices[0];
    var needed = group.choices.some(function (one) { return one.required || one.getAttribute('aria-required') === 'true'; })
      || (first.closest('fieldset, [role=radiogroup], [role=group]') || {}).getAttribute?.('aria-required') === 'true' || /\*\s*$/.test(group.question);
    if (needed && !group.done) left.push(group.question);
  }
  for (var menu of document.querySelectorAll('button[aria-haspopup="listbox"]')) {
    var shown = (menu.innerText || '').trim();
    if (jobpilotVisible(menu) && (!shown || /^select one$/i.test(shown)) && (menu.getAttribute('aria-required') === 'true' || /\*/.test(jobpilotQuestionText(menu) || menu.getAttribute('aria-label') || ''))) {
      left.push(jobpilotQuestionText(menu) || menu.getAttribute('aria-label') || 'a dropdown');
    }
  }
  return left.map(function (label) { return String(label).replace(/\s+/g, ' ').replace(/[*\s]+$/, '').trim().slice(0, 120); }).slice(0, 10);
}

/** What changes when the page moves on: the address, headings and field labels. */
function jobpilotSignature() {
  var headings = [...document.querySelectorAll('h1, h2, h3, legend, [data-automation-id="pageHeader"]')].filter(jobpilotVisible).map(function (node) { return node.innerText; }).join('|');
  var labels = [...document.querySelectorAll('input, textarea, select, button[aria-haspopup="listbox"]')].filter(jobpilotVisible).map(function (node) { return jobpilotLabelOf(node); }).join('|');
  return (location.href + '#' + headings + '#' + labels).slice(0, 4000);
}

/** Read-only: this frame's step buttons and what still needs the user. Changes nothing. */
function jobpilotSteps(fields, options) {
  var next = [], submit = [], unknown = 0;
  for (var element of jobpilotButtons()) {
    var kind = jobpilotButtonKind(element);
    if (kind === 'next' && !next.includes(jobpilotButtonText(element))) next.push(jobpilotButtonText(element));
    if (kind === 'submit' && !submit.includes(jobpilotButtonText(element))) submit.push(jobpilotButtonText(element));
    if (kind === 'unknown-submit') unknown++;
  }
  var challenge = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare"], .cf-turnstile, .h-captcha'));
  var drafted = [...document.querySelectorAll('input, textarea')].filter(function (element) { return element.title && element.title.indexOf('Drafted by JobPilot AI') === 0 && jobpilotVisible(element); }).length;
  return { origin: location.origin, url: location.href, next: next, submit: submit, unknownSubmit: unknown, guard: jobpilotBlockingGuard(fields, options) || (challenge ? 'CHALLENGE' : null),
    requiredLeft: jobpilotRequiredLeft(), drafted: drafted, signature: jobpilotSignature(), text: (document.body.innerText || '').slice(0, 20000) };
}

/**
 * Presses the one button of `kind` whose text is exactly `label`, after checking the page again. Next is pressed only
 * when the page shows no Submit button; Submit only when it is the only Submit button. Returns true when pressed.
 */
function jobpilotPress(kind, label) {
  if (kind !== 'next' && kind !== 'submit') return false;
  var buttons = jobpilotButtons();
  var kinds = buttons.map(jobpilotButtonKind);
  if (kind === 'next' && kinds.some(function (one) { return one === 'submit' || one === 'unknown-submit'; })) return false;
  var labels = new Set(buttons.filter(function (_, i) { return kinds[i] === kind; }).map(jobpilotButtonText));
  if (labels.size !== 1 || !labels.has(label)) return false;
  var target = buttons.find(function (element, i) { return kinds[i] === kind && jobpilotButtonText(element) === label; });
  target.click();
  return true;
}

/** True when the page now says the application arrived, in words that were not on it before. */
function jobpilotConfirmation(before) {
  var now = String(document.body.innerText || '');
  var said = /(thank you for (applying|your application)|application (has been |was )?(submitted|received|sent)|we('ve| have) received your application|successfully (applied|submitted))/i;
  var match = now.match(said);
  return Boolean(match) && String(before || '').toLowerCase().indexOf(match[0].toLowerCase()) < 0;
}
