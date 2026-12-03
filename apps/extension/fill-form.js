// Injected into the page the user is looking at, only after they click "Fill" in the side panel.
// It fills empty, visible fields and never submits: the user checks every field and submits themselves.

// `var` and function declarations: the file is injected again on every click, and `const` would throw on redeclaration.
// A label naming one of these is about someone or something else ("First name", "Company phone", "Referee email").
var JOBPILOT_QUALIFIERS = ['first', 'last', 'middle', 'given', 'family', 'company', 'employer', 'reference', 'referee', 'emergency', 'manager', 'confirm'];

function jobpilotWords(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// Labels also split camelCase ids ("coverLetter"), keeping the whole word too ("LinkedIn" stays "linkedin").
function jobpilotLabelWords(text) {
  return jobpilotWords(text).concat(jobpilotWords(String(text || '').replace(/([a-z])([A-Z])/g, '$1 $2')));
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
  parts.push(element.getAttribute('aria-label'), element.getAttribute('placeholder'), element.getAttribute('autocomplete'), element.name, element.id);
  return parts.filter(Boolean).join(' ');
}

/** An HTTPS frame from another site: the browser hides its form from this page, but it can open in its own tab. */
function jobpilotIsEmbeddedForm(src, pageOrigin) {
  try { var url = new URL(src); return url.protocol === 'https:' && url.origin !== pageOrigin && !url.username && !url.password; }
  catch (error) { return false; }
}

function jobpilotFill(fields) {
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
    filled.push({ label: label.slice(0, 80), key: field.key });
  }
  // Small frames are ads, chat widgets or trackers, not application forms.
  var embedded = [...document.querySelectorAll('iframe')]
    .filter(function (frame) { var box = frame.getBoundingClientRect(); return box.width >= 300 && box.height >= 200 && jobpilotIsEmbeddedForm(frame.src, location.origin); })
    .map(function (frame) { return frame.src; });
  return { origin: location.origin, filled: filled, embeddedForms: [...new Set(embedded)].slice(0, 3) };
}
