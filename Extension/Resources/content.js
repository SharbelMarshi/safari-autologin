(() => {
'use strict';

// Safari can race a manifest document_start script with a fallback injection
// from the popup. Keep a page-global sentinel and put all
// lexical declarations inside this function so a second execution is a safe
// no-op instead of a duplicate-variable SyntaxError.
if (globalThis.__autoLoginContentLoaded) {
  return;
}
globalThis.__autoLoginContentLoaded = true;

const browserApi = typeof browser !== 'undefined' ? browser : typeof chrome !== 'undefined' ? chrome : null;
const MAX_AUTOFILL_ATTEMPTS = 7;
const AUTOFILL_RETRY_DELAYS = [250, 750, 1500, 3000, 6000, 10000];
const MAX_DETECTED_FIELDS = 12;

let cachedHostname = '';
let cachedRule = null;
let cachedRulePromise = null;
let autofillAttemptCount = 0;
let autofillStopped = false;
let mutationObserver = null;
let observerTimer = null;
let retryTimers = [];
let lastAutoFillLocation = '';

// --- Diagnostics -------------------------------------------------------------
// Every reason an automatic fill can be skipped used to be silent. Keep the most
// recent outcome so the popup can say why this page was (or was not) filled.
const SECRET_LOOKUP_TIMEOUT_MS = 5000;
const bootInfo = {
  readyState: typeof document !== 'undefined' ? document.readyState || '' : '',
  msAfterNavigation: typeof performance !== 'undefined' ? Math.round(performance.now()) : -1
};
let lastSecretLookup = '';
let lastStorageError = '';
let autoFillStatus = { code: 'idle', detail: 'No automatic attempt has run on this page yet.', attempts: 0 };

function setAutoFillStatus(code, detail) {
  autoFillStatus = { code, detail, attempts: autofillAttemptCount, at: Date.now() };
}

function getAutoFillDiagnostics() {
  return {
    ...autoFillStatus,
    boot: bootInfo,
    hostname: window.location.hostname,
    path: window.location.pathname
  };
}

function getLocationKey() {
  return window.location.href;
}

function resetAutoFillSession() {
  autofillStopped = false;
  autofillAttemptCount = 0;
  clearRetryTimers();
  disconnectObserver();
}

function updateCachedRule(hostname, rule) {
  const normalized = hostname.toLowerCase().trim();
  cachedHostname = normalized;
  cachedRule = rule;
  cachedRulePromise = Promise.resolve(rule);
}

function looksLikeOtpField(field) {
  const name = (field?.name || '').toLowerCase();
  const id = (field?.id || '').toLowerCase();
  const autocomplete = (field?.autocomplete || '').toLowerCase();
  const metadata = `${name} ${id}`;
  return (
    autocomplete.includes('one-time-code') ||
    /(?:^|[_\-\s])(otp|2fa|mfa)(?:code|token|$|[_\-\s])/.test(metadata) ||
    /one[_\-\s]?time|verification[_\-\s]?(code|token)|authenticator[_\-\s]?(code|token)/.test(metadata)
  );
}

function isVisibleField(field) {
  return Boolean(field && !(field.offsetParent === null && field.getClientRects().length === 0));
}

function isFillableField(field) {
  if (!isVisibleField(field) || field.disabled || field.readOnly) {
    return false;
  }

  const type = (field.type || '').toLowerCase();
  if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'search'].includes(type)) {
    return false;
  }

  return ['text', 'email', 'password', 'tel', 'number', ''].includes(type);
}

function inferFieldType(field) {
  return (field.type || '').toLowerCase() === 'password' ? 'password' : 'text';
}

function getFieldRect(field) {
  const rect = field.getBoundingClientRect();
  return {
    top: Math.round(rect.top),
    left: Math.round(rect.left),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  };
}

function isLikelyTextField(field) {
  return inferFieldType(field) !== 'password';
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function humanizeFieldToken(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getAriaLabelledByText(field) {
  const ids = String(field.getAttribute('aria-labelledby') || '')
    .split(/\s+/)
    .filter(Boolean);

  return ids
    .map((id) => document.getElementById(id)?.textContent || '')
    .join(' ')
    .trim();
}

function inferFieldLabel(field, index) {
  const escapedId = field.id && globalThis.CSS?.escape ? CSS.escape(field.id) : field.id;
  const labelFromFor = escapedId ? document.querySelector(`label[for="${escapedId}"]`)?.textContent : '';
  const wrapperLabel = field.closest('label')?.textContent || '';
  const ariaLabel = field.getAttribute('aria-label') || '';
  const ariaLabelledBy = getAriaLabelledByText(field);
  const placeholder = field.getAttribute('placeholder') || '';
  const autocomplete = field.getAttribute('autocomplete') || '';
  const name = field.getAttribute('name') || '';
  const id = field.getAttribute('id') || '';
  const text = [labelFromFor, wrapperLabel, ariaLabel, ariaLabelledBy, placeholder, autocomplete, name, id]
    .map((value) => humanizeFieldToken(value))
    .find(Boolean);

  if (text) {
    return text.slice(0, 120);
  }

  return inferFieldType(field) === 'password' ? 'Password' : `Field ${index + 1}`;
}

function inferFieldMeaning(field, index) {
  const label = normalizeText(inferFieldLabel(field, index));
  const name = normalizeText(field.getAttribute('name'));
  const id = normalizeText(field.getAttribute('id'));
  const placeholder = normalizeText(field.getAttribute('placeholder'));
  const autocomplete = normalizeText(field.getAttribute('autocomplete'));
  const haystack = [label, name, id, placeholder, autocomplete].join(' ');

  if (inferFieldType(field) === 'password') {
    return 'password';
  }

  const autocompleteMeaning = {
    username: 'username',
    email: 'username',
    tel: 'phone',
    organization: 'organization',
    'organization-title': 'organization-title',
    'given-name': 'given-name',
    'family-name': 'family-name',
    'postal-code': 'postal-code',
    country: 'country',
    'country-name': 'country'
  }[autocomplete];

  if (autocompleteMeaning) {
    return autocompleteMeaning;
  }

  if (/identity|national id|student id|id number|תעודת זהות|מספר זהות|מספר מזהה/.test(haystack)) {
    return 'identity';
  }

  if (/email|e-mail|username|user name|login|שם משתמש|משתמש/.test(haystack)) {
    return 'username';
  }

  if (/tenant|workspace|organization|organisation|company|business|domain|חברה|ארגון/.test(haystack)) {
    return 'organization';
  }

  if (/account|customer|member|employee|client|policy|חשבון|לקוח|עובד/.test(haystack)) {
    return 'account';
  }

  if (/phone|mobile|telephone|טלפון|נייד/.test(haystack)) {
    return 'phone';
  }

  if (/pin|passcode|access code|security code|קוד גישה/.test(haystack)) {
    return 'access-code';
  }

  const stableToken = normalizeText(name || id || label)
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);

  if (stableToken) {
    return `custom:${stableToken}`;
  }

  return `text-${index + 1}`;
}

function getFieldDescriptor(field, index) {
  const rect = getFieldRect(field);
  return {
    id: field.id || field.name || `field-${index + 1}`,
    label: inferFieldLabel(field, index),
    type: inferFieldType(field),
    meaning: inferFieldMeaning(field, index),
    position: `${rect.top}:${rect.left}`
  };
}

const CAPTCHA_SELECTORS = [
  'iframe[src*="recaptcha" i]',
  'iframe[src*="hcaptcha" i]',
  'iframe[src*="turnstile" i]',
  'iframe[src*="arkoselabs" i]',
  '.g-recaptcha',
  '.h-captcha',
  '.cf-turnstile',
  '[data-sitekey]',
  '[class*="captcha" i]',
  '[id*="captcha" i]',
  'input[name*="captcha" i]',
  'img[src*="captcha" i]'
].join(', ');

// Markers of an invisible captcha (reCAPTCHA v3 / v2-invisible, passive
// Turnstile). These run inside the page's own submit handler and ask the user
// for nothing, so they must not block auto-submit.
const INVISIBLE_CAPTCHA_SELECTORS = ['.grecaptcha-badge', '[data-size="invisible" i]'].join(', ');

function detectCaptcha(scope) {
  const root = scope || document;
  return Array.from(root.querySelectorAll(CAPTCHA_SELECTORS)).some((element) => {
    if (element.closest(INVISIBLE_CAPTCHA_SELECTORS)) {
      return false;
    }

    if (element instanceof HTMLInputElement) {
      // A hidden input is only where an invisible captcha drops its token; it is
      // never a challenge. A visible one is a "type the code" box, and that does
      // gate submission even before it finishes rendering.
      return (element.type || '').toLowerCase() !== 'hidden';
    }

    return element.getClientRects().length > 0;
  });
}

function setFieldValue(field, value) {
  if (!field) return false;

  const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) {
    setter.call(field, value);
  } else {
    field.value = value;
  }

  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

function getCandidateFields(form) {
  const scope = form || document;
  return Array.from(scope.querySelectorAll('input'))
    .filter((field) => isFillableField(field) && !looksLikeOtpField(field))
    .sort((left, right) => {
      const leftRect = getFieldRect(left);
      const rightRect = getFieldRect(right);
      const verticalDelta = leftRect.top - rightRect.top;

      if (Math.abs(verticalDelta) > 8) {
        return verticalDelta;
      }

      return leftRect.left - rightRect.left;
    });
}

function getFastTextCandidates(scope) {
  const directSelectors = [
    'input[autocomplete="username"]',
    'input[autocomplete="email"]',
    'input[type="email"]',
    'input[name*="user" i]',
    'input[name*="email" i]',
    'input[name*="login" i]',
    'input[id*="user" i]',
    'input[id*="email" i]',
    'input[id*="login" i]',
    'input[type="text"]',
    'input[type="tel"]',
    'input[type="number"]'
  ];

  const seen = new Set();
  const matches = [];

  directSelectors.forEach((selector) => {
    scope.querySelectorAll(selector).forEach((field) => {
      if (!seen.has(field) && isFillableField(field) && !looksLikeOtpField(field) && isLikelyTextField(field)) {
        seen.add(field);
        matches.push(field);
      }
    });
  });

  return matches.sort((left, right) => {
    const leftRect = getFieldRect(left);
    const rightRect = getFieldRect(right);
    const verticalDelta = leftRect.top - rightRect.top;
    if (Math.abs(verticalDelta) > 8) {
      return verticalDelta;
    }
    return leftRect.left - rightRect.left;
  });
}

function getFastPasswordCandidate(scope) {
  const directMatch =
    scope.querySelector('input[autocomplete="current-password"]') ||
    scope.querySelector('input[autocomplete="password"]') ||
    scope.querySelector('input[type="password"]');

  return directMatch && isFillableField(directMatch) ? directMatch : null;
}

function scoreForm(form) {
  const fastPassword = getFastPasswordCandidate(form);
  const fastText = getFastTextCandidates(form);
  const fields = fastPassword || fastText.length ? [...fastText, ...(fastPassword ? [fastPassword] : [])] : getCandidateFields(form);
  const passwordCount = fields.filter((field) => inferFieldType(field) === 'password').length;
  const textCount = fields.length - passwordCount;
  return passwordCount * 10 + textCount;
}

function isSecureContextForPasswords() {
  const { protocol, hostname } = window.location;
  if (protocol === 'https:') {
    return true;
  }

  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost');
}

// Keywords are bounded by non-letters so e.g. "/preset" or "/joint" don't match.
const REGISTRATION_URL_PATTERN = /(?:^|[^a-z])(sign[-_]?up|signup|register|registration|create[-_]?account|reset|forgot|recover|change[-_]?password|new[-_]?password)(?:[^a-z]|$)|הרשמה/i;

function formHasRegistrationSignals(form) {
  const scope = form || document;

  if (scope.querySelector('input[autocomplete="new-password"]')) {
    return true;
  }

  return getVisiblePasswordFields(scope).length >= 2;
}

function formLooksLikeRegistrationOrReset(form) {
  if (formHasRegistrationSignals(form)) {
    return true;
  }

  const action = (form && form.getAttribute('action')) || '';
  return REGISTRATION_URL_PATTERN.test(action) || REGISTRATION_URL_PATTERN.test(window.location.pathname);
}

function findAutofillTargetForm() {
  const fields = findBestLoginFields();
  const passwordField = fields.find((field) => inferFieldType(field) === 'password');
  return (passwordField || fields[0])?.closest('form') || null;
}

function findBestLoginFields() {
  const forms = Array.from(document.querySelectorAll('form'));
  const scoredForms = forms
    .map((form) => ({
      form,
      // Push registration/reset forms below any plausible login form.
      score: scoreForm(form) - (formLooksLikeRegistrationOrReset(form) ? 1000 : 0)
    }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score);

  if (scoredForms.length > 0) {
    const bestForm = scoredForms[0].form;
    const fastText = getFastTextCandidates(bestForm);
    const fastPassword = getFastPasswordCandidate(bestForm);

    if (fastText.length || fastPassword) {
      const merged = [...fastText];
      if (fastPassword && !merged.includes(fastPassword)) {
        merged.push(fastPassword);
      }
      return merged;
    }

    return getCandidateFields(bestForm);
  }

  const fastText = getFastTextCandidates(document);
  const fastPassword = getFastPasswordCandidate(document);
  if (fastText.length || fastPassword) {
    const merged = [...fastText];
    if (fastPassword && !merged.includes(fastPassword)) {
      merged.push(fastPassword);
    }
    return merged;
  }

  return getCandidateFields(document);
}

function detectLoginFields() {
  return findBestLoginFields().slice(0, MAX_DETECTED_FIELDS).map((field, index) => getFieldDescriptor(field, index));
}

function findSubmitButton(scope) {
  if (!scope) {
    return null;
  }

  const direct = scope.querySelector('button[type="submit"], input[type="submit"]');
  if (direct) {
    return direct;
  }

  return (
    Array.from(scope.querySelectorAll('button, input[type="button"]')).find((element) => {
      const text = (element.value || element.textContent || '').trim().toLowerCase();
      return /login|log in|sign in|continue|submit|כניסה|התחבר|התחברות/.test(text);
    }) || null
  );
}

function closestCommonContainer(elements) {
  let node = elements[0]?.parentElement || null;
  while (node && !elements.every((element) => node.contains(element))) {
    node = node.parentElement;
  }

  return node;
}

// For logins without a <form> (sites that submit via script): search the
// filled fields' common container, then a few ancestors, for a submit control.
function findFormlessSubmitButton(elements) {
  let scope = closestCommonContainer(elements);
  for (let level = 0; scope && scope !== document.documentElement; level += 1) {
    const button = findSubmitButton(scope);
    if (button) {
      return button;
    }

    if (level >= 4) {
      break;
    }

    scope = scope.parentElement;
  }

  return null;
}

function pressEnter(field) {
  const options = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
  field.dispatchEvent(new KeyboardEvent('keydown', options));
  field.dispatchEvent(new KeyboardEvent('keypress', options));
  field.dispatchEvent(new KeyboardEvent('keyup', options));
}

function submitForm(form) {
  if (!form) {
    return false;
  }

  const submitButton = findSubmitButton(form);
  if (submitButton) {
    submitButton.click();
    return true;
  }

  if (typeof form.requestSubmit === 'function') {
    form.requestSubmit();
    return true;
  }

  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  if (typeof form.submit === 'function') {
    form.submit();
    return true;
  }

  return false;
}

function detectAmbiguousForms() {
  const forms = Array.from(document.querySelectorAll('form'));
  return forms.filter((form) => {
    const fields = getCandidateFields(form);
    const hasPassword = fields.some((field) => inferFieldType(field) === 'password');
    const hasUsername = fields.some((field) => inferFieldType(field) !== 'password');
    return Boolean(hasPassword && hasUsername);
  }).length > 1;
}

function getVisiblePasswordFields(scope) {
  return Array.from(scope.querySelectorAll('input[type="password"], input[autocomplete="current-password"], input[autocomplete="password"]')).filter(
    (field) => isFillableField(field)
  );
}

function getLoginTextSignal(scope) {
  const action = scope instanceof HTMLFormElement ? scope.getAttribute('action') || '' : '';
  const text = [window.location.pathname, document.title, document.body?.innerText || '', action].join(' ').toLowerCase();
  return /login|log in|sign in|signin|auth|כניסה|התחבר|התחברות/.test(text);
}

function pageLooksLikeLoginPage() {
  const forms = Array.from(document.querySelectorAll('form'));

  const formLooksLikeLogin = forms.some((form) => {
    const candidateFields = getCandidateFields(form);
    const passwordFields = candidateFields.filter((field) => inferFieldType(field) === 'password');
    const textFields = candidateFields.filter((field) => inferFieldType(field) !== 'password');
    const hasLoginAutocomplete =
      Boolean(form.querySelector('input[autocomplete="username"]')) && Boolean(form.querySelector('input[autocomplete="current-password"]'));

    if (passwordFields.length === 1 && textFields.length >= 1) {
      return true;
    }

    return hasLoginAutocomplete && getLoginTextSignal(form);
  });

  if (formLooksLikeLogin) {
    return true;
  }

  const pagePasswordFields = getVisiblePasswordFields(document);
  const pageTextFields = getCandidateFields(document).filter((field) => inferFieldType(field) !== 'password');
  return pagePasswordFields.length === 1 && pageTextFields.length >= 1 && getLoginTextSignal(document);
}

function normalizePathname(pathname) {
  const value = String(pathname || '').trim();
  if (!value) {
    return '';
  }

  if (value.startsWith('/')) {
    return value;
  }

  return `/${value}`;
}

function hasVisibleLoginFields() {
  return Boolean(getFastPasswordCandidate(document)) && getFastTextCandidates(document).length > 0;
}

function ruleHasPasswordValue(rule) {
  return Boolean(rule?.fields?.some((field) => field.type === 'password' && (field.value || field.secretRef)));
}

function getAutoFillSkipReason(rule) {
  if (ruleHasPasswordValue(rule) && !isSecureContextForPasswords()) {
    return 'This page is plain HTTP, so the saved password is not filled.';
  }

  const savedLoginPagePath = normalizePathname(rule?.loginPagePath);
  const currentPath = normalizePathname(window.location.pathname);
  if (savedLoginPagePath && currentPath !== savedLoginPagePath) {
    return `This page's path (${currentPath}) is not the login page path saved for this site (${savedLoginPagePath}).`;
  }

  if (savedLoginPagePath) {
    // The user pinned this path, so only hard DOM signals (a registration or
    // password-change form) may still veto the fill.
    return formHasRegistrationSignals(findAutofillTargetForm())
      ? 'The form looks like a sign-up or password-change form (two password fields or autocomplete="new-password").'
      : '';
  }

  if (formLooksLikeRegistrationOrReset(findAutofillTargetForm())) {
    return 'The form or its URL looks like a sign-up or password-reset page.';
  }

  if (hasVisibleLoginFields() || pageLooksLikeLoginPage()) {
    return '';
  }

  return 'No visible username and password fields were found on this page.';
}

function shouldAttemptAutoFill(rule) {
  return !getAutoFillSkipReason(rule);
}

function normalizeIncomingFields(payload) {
  const fields = Array.isArray(payload?.fields) ? payload.fields : [];

  if (fields.length > 0) {
    return fields.map((field, index) => ({
      id: field?.id || `field-${index + 1}`,
      label: field?.label || `Field ${index + 1}`,
      value: String(field?.value || ''),
      type: field?.type === 'password' ? 'password' : 'text',
      meaning: field?.meaning || (field?.type === 'password' ? 'password' : `text-${index + 1}`)
    }));
  }

  return [
    { id: 'username', label: 'Username or email', value: payload?.username || '', type: 'text', meaning: 'username' },
    { id: 'password', label: 'Password', value: payload?.password || '', type: 'password', meaning: 'password' }
  ];
}

function matchRequestedField(savedField, availableFields) {
  if (!availableFields.length) {
    return null;
  }

  const normalizedMeaning = savedField.meaning || '';

  if (normalizedMeaning) {
    const exactMeaningMatch = availableFields.find((field, index) => {
      if (field.meaning === normalizedMeaning) {
        availableFields.splice(index, 1);
        return true;
      }
      return false;
    });

    if (exactMeaningMatch) {
      return exactMeaningMatch;
    }
  }

  if (savedField.type === 'password') {
    const passwordMatch = availableFields.find((field, index) => {
      if (field.type === 'password') {
        availableFields.splice(index, 1);
        return true;
      }
      return false;
    });

    if (passwordMatch) {
      return passwordMatch;
    }
  }

  const fallback = availableFields.shift() || null;
  return fallback;
}

function fillLoginForm(payload) {
  const result = {
    ok: false,
    message: 'No login form found.',
    matchedFields: 0,
    totalFields: 0,
    submitted: false
  };

  const insecure = !isSecureContextForPasswords();
  const savedFieldsWithValues = normalizeIncomingFields(payload).filter((field) => field.value);
  const requestedFields = insecure
    ? savedFieldsWithValues.filter((field) => field.type !== 'password')
    : savedFieldsWithValues;
  const droppedInsecurePasswords = savedFieldsWithValues.length - requestedFields.length;

  if (!requestedFields.length) {
    result.message = droppedInsecurePasswords
      ? 'Password autofill is disabled on insecure (HTTP) pages.'
      : 'No saved values to fill.';
    return result;
  }

  const candidateFields = findBestLoginFields();
  if (!candidateFields.length) {
    result.message = 'No login form could be identified.';
    return result;
  }

  const availableFields = candidateFields.map((field, index) => ({
    element: field,
    ...getFieldDescriptor(field, index)
  }));

  result.totalFields = requestedFields.length;

  const filledEntries = [];
  requestedFields.forEach((savedField) => {
    const targetField = matchRequestedField(savedField, availableFields);
    if (targetField?.element && setFieldValue(targetField.element, savedField.value)) {
      result.matchedFields += 1;
      filledEntries.push({ element: targetField.element, savedField });
    }
  });

  if (result.matchedFields < requestedFields.length) {
    result.message = 'The form was partially filled.';
    return result;
  }

  result.ok = true;
  result.message = droppedInsecurePasswords
    ? 'Filled non-password fields; password autofill is disabled on insecure (HTTP) pages.'
    : 'Filled the form.';

  if (!payload?.autoSubmit) {
    return result;
  }

  if (insecure) {
    result.message = 'Filled the form. Auto-submit is disabled on insecure (HTTP) pages.';
    return result;
  }

  // Auto-submit requires a filled username-like field and a filled password
  // field that belong together — the same <form>, or for script-driven logins
  // without a <form>, the same page container.
  const filledPasswordEntry = filledEntries.find((entry) => entry.savedField.type === 'password');
  const filledTextEntry = filledEntries.find((entry) => entry.savedField.type !== 'password');

  if (!filledPasswordEntry || !filledTextEntry) {
    result.message = 'Filled the form. Auto-submit needs both a username and a password.';
    return result;
  }

  const targetForm = filledPasswordEntry.element.closest('form') || null;
  const filledElements = filledEntries.map((entry) => entry.element);
  const submitScope = targetForm || closestCommonContainer(filledElements);

  if (targetForm && !filledElements.every((element) => targetForm.contains(element))) {
    result.message = 'Filled the form. Auto-submit needs the username and password inside a single form.';
    return result;
  }

  if (formHasRegistrationSignals(submitScope)) {
    result.message = 'Filled the form. Auto-submit is disabled on registration and password-change forms.';
    return result;
  }

  const hasOtp = Array.from(submitScope?.querySelectorAll('input') || []).some(
    (field) => isVisibleField(field) && looksLikeOtpField(field)
  );
  if (hasOtp || detectCaptcha(submitScope) || detectAmbiguousForms()) {
    result.message = 'Filled the form. Safety checks blocked automatic submission.';
    return result;
  }

  if (targetForm) {
    if (submitForm(targetForm)) {
      result.submitted = true;
      result.message = 'Filled and submitted the form.';
    }
    return result;
  }

  const formlessButton = findFormlessSubmitButton(filledElements);
  if (formlessButton) {
    formlessButton.click();
    result.submitted = true;
    result.message = 'Filled and submitted the form.';
    return result;
  }

  pressEnter(filledPasswordEntry.element);
  result.submitted = true;
  result.message = 'Filled the form and pressed Enter to submit.';
  return result;
}

function stopAutoFill() {
  autofillStopped = true;
  disconnectObserver();
  clearRetryTimers();
}

function beginAutoFillForCurrentPage() {
  if (autofillStopped) {
    return;
  }

  getCachedRule(window.location.hostname).then((rule) => {
    if (!rule) {
      setAutoFillStatus(
        'no-rule',
        lastStorageError
          ? `Saved sites could not be read from extension storage: ${lastStorageError}`
          : `No saved rule for ${window.location.hostname}.`
      );
    }

    if (!rule?.autoFill || autofillStopped) {
      return;
    }

    tryAutoFill(rule);

    if (!autofillStopped && autofillAttemptCount < MAX_AUTOFILL_ATTEMPTS) {
      scheduleRetryAttempts();
    }

    setupMutationObserver();
  });
}

function onLocationMaybeChanged() {
  const locationKey = getLocationKey();
  if (locationKey === lastAutoFillLocation) {
    return;
  }

  lastAutoFillLocation = locationKey;
  resetAutoFillSession();
  invalidateRuleCache();
  beginAutoFillForCurrentPage();
}

function installNavigationListeners() {
  window.addEventListener('popstate', onLocationMaybeChanged);
  window.addEventListener('hashchange', onLocationMaybeChanged);

  const { pushState, replaceState } = history;
  history.pushState = function pushStatePatched(...args) {
    const result = pushState.apply(this, args);
    onLocationMaybeChanged();
    return result;
  };
  history.replaceState = function replaceStatePatched(...args) {
    const result = replaceState.apply(this, args);
    onLocationMaybeChanged();
    return result;
  };
}

function tryAutoFill(rule, options = {}) {
  const manual = Boolean(options.manual);

  if (!manual && autofillStopped) {
    return { attempted: false, success: false };
  }

  if (!manual && autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS) {
    stopAutoFill();
    return { attempted: false, success: false, exhausted: true };
  }

  if (!rule?.autoFill && !manual) {
    return { attempted: false, success: false };
  }

  // A Keychain-backed password can be briefly unavailable while Safari wakes
  // the background service worker and native extension after a page load. Do
  // not treat the remaining non-secret fields as a complete autofill: retry
  // the whole rule so the password is never silently omitted.
  if (ruleNeedsSecretResolution(rule)) {
    if (!manual) {
      autofillAttemptCount += 1;
      if (autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS) {
        stopAutoFill();
      }
    }

    setAutoFillStatus(
      'password-unavailable',
      lastSecretLookup || 'The saved password could not be loaded from the macOS Keychain.'
    );

    return {
      attempted: true,
      success: false,
      transient: true,
      exhausted: !manual && autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS
    };
  }

  const skipReason = manual ? '' : getAutoFillSkipReason(rule);
  if (skipReason) {
    setAutoFillStatus('skipped', skipReason);
    return { attempted: false, success: false, skipped: true };
  }

  const result = fillLoginForm({
    fields: rule.fields || [],
    autoSubmit: Boolean(rule.autoSubmit)
  });

  const success = Boolean(result.ok && result.matchedFields === result.totalFields && result.totalFields > 0);

  if (!manual) {
    autofillAttemptCount += 1;

    if (success || autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS) {
      stopAutoFill();
    }
  } else if (success) {
    stopAutoFill();
  }

  setAutoFillStatus(
    success ? 'filled' : 'not-filled',
    `${result.message} (${result.matchedFields} of ${result.totalFields} saved fields matched)`
  );

  return { attempted: true, success, result };
}

async function autoFillIfEnabled() {
  const rule = await getCachedRule(window.location.hostname);
  return tryAutoFill(rule);
}

function normalizeStoredRule(hostname, rule) {
  if (!rule) {
    return null;
  }

  const fields = Array.isArray(rule.fields)
    ? rule.fields.map((field, index) => ({
        id: field?.id || `field-${index + 1}`,
        label: field?.label || `Field ${index + 1}`,
        value: String(field?.value || ''),
        type: field?.type === 'password' ? 'password' : 'text',
        meaning: field?.meaning || (field?.type === 'password' ? 'password' : `text-${index + 1}`),
        secretRef: String(field?.secretRef || '')
      }))
    : [
        { id: 'username', label: 'Username or email', value: rule.username || '', type: 'text', meaning: 'username', secretRef: '' },
        { id: 'password', label: 'Password', value: rule.password || '', type: 'password', meaning: 'password', secretRef: '' }
      ];

  return {
    hostname,
    fields,
    loginPagePath: String(rule.loginPagePath || '').trim(),
    autoFill: true,
    autoSubmit: rule.autoSubmit !== false
  };
}

function ruleNeedsSecretResolution(rule) {
  return Boolean(rule?.fields?.some((field) => field.secretRef && !field.value));
}

function requestSecretsFromBackground(refs) {
  const request = browserApi.runtime.sendMessage({
    type: 'RESOLVE_SECRETS',
    hostname: window.location.hostname.toLowerCase().trim(),
    refs
  });

  if (typeof setTimeout !== 'function') {
    return request;
  }

  // Safari can leave a message to a sleeping background script unanswered
  // forever. Without a deadline that would freeze every later retry too.
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), SECRET_LOOKUP_TIMEOUT_MS);
    request.then(
      (response) => {
        clearTimeout(timer);
        resolve(response);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function describeSecretLookup(response, refs) {
  if (!response) {
    return 'The background script gave no answer to the password request (it was not running and did not wake up).';
  }

  if (response.timedOut) {
    return `The background script did not answer the password request within ${SECRET_LOOKUP_TIMEOUT_MS / 1000} seconds.`;
  }

  if (!response.ok) {
    return `The background script refused the password request${response.reason ? `: ${response.reason}` : '.'}`;
  }

  if (response.native === 'unavailable') {
    return 'The background script could not reach the native app that reads the macOS Keychain.';
  }

  const values = response.values || {};
  if (refs.some((ref) => !values[ref])) {
    return response.unknownRefs
      ? 'The saved rule changed while the password was being loaded.'
      : 'The macOS Keychain returned no password for this site (the entry is missing or this build cannot read it).';
  }

  return '';
}

async function resolveRuleSecrets(rule) {
  if (!ruleNeedsSecretResolution(rule)) {
    return rule;
  }

  try {
    const refs = rule.fields.filter((field) => field.secretRef && !field.value).map((field) => field.secretRef);
    const response = await requestSecretsFromBackground(refs);
    lastSecretLookup = describeSecretLookup(response, refs);
    const values = response?.values || {};
    return {
      ...rule,
      fields: rule.fields.map((field) =>
        field.secretRef && !field.value ? { ...field, value: values[field.secretRef] || '' } : field
      )
    };
  } catch (error) {
    lastSecretLookup = `The password request to the background script failed: ${error?.message || error}`;
    return rule;
  }
}

function loadRuleFromStorage(hostname) {
  const normalized = hostname.toLowerCase().trim();
  return browserApi.storage.local
    .get('sites')
    .then((result) => normalizeStoredRule(normalized, (result.sites || {})[normalized] || null))
    .then((rule) => (rule?.autoFill ? resolveRuleSecrets(rule) : rule))
    .catch((error) => {
      lastStorageError = String(error?.message || error);
      return null;
    });
}

function invalidateRuleCache() {
  cachedHostname = '';
  cachedRule = null;
  cachedRulePromise = null;
}

async function getCachedRule(hostname) {
  if (cachedHostname === hostname && cachedRule) {
    return cachedRule;
  }

  if (cachedHostname === hostname && cachedRulePromise) {
    return cachedRulePromise;
  }

  const requestedHostname = hostname.toLowerCase().trim();
  cachedHostname = requestedHostname;
  cachedRulePromise = loadRuleFromStorage(requestedHostname).then((rule) => {
    if (cachedHostname !== requestedHostname) {
      return rule;
    }

    if (ruleNeedsSecretResolution(rule)) {
      // An empty Keychain response is often transient during startup. Keeping
      // it cached would make every scheduled retry reuse the same empty rule.
      cachedRule = null;
      cachedRulePromise = null;
    } else {
      cachedRule = rule;
    }

    return rule;
  });

  return cachedRulePromise;
}

function clearRetryTimers() {
  retryTimers.forEach((timer) => window.clearTimeout(timer));
  retryTimers = [];
}

function disconnectObserver() {
  if (mutationObserver) {
    mutationObserver.disconnect();
    mutationObserver = null;
  }

  if (observerTimer) {
    window.cancelAnimationFrame(observerTimer);
    observerTimer = null;
  }
}

function setupMutationObserver() {
  if (mutationObserver || autofillStopped) {
    return;
  }

  mutationObserver = new MutationObserver(() => {
    if (observerTimer || autofillStopped || autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS) {
      return;
    }

    observerTimer = window.requestAnimationFrame(async () => {
      observerTimer = null;
      if (autofillStopped || autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS) {
        return;
      }

      const outcome = await autoFillIfEnabled();
      if (outcome.success || outcome.exhausted) {
        disconnectObserver();
      }
    });
  });

  mutationObserver.observe(document.documentElement, {
    childList: true,
    subtree: true
  });
}

function scheduleRetryAttempts() {
  if (autofillStopped || autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS) {
    return;
  }

  clearRetryTimers();
  AUTOFILL_RETRY_DELAYS.forEach((delay) => {
    const timer = window.setTimeout(async () => {
      if (autofillStopped || autofillAttemptCount >= MAX_AUTOFILL_ATTEMPTS) {
        return;
      }

      await autoFillIfEnabled();
    }, delay);

    retryTimers.push(timer);
  });
}

browserApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'PING_AUTOLOGIN') {
    sendResponse({ ok: true, hostname: window.location.hostname });
    return true;
  }
  if (message?.type === 'DETECT_LOGIN_FIELDS') {
    sendResponse({ ok: true, fields: detectLoginFields(), autoFillStatus: getAutoFillDiagnostics() });
    return true;
  }
  if (message?.type === 'FILL_NOW') {
    resetAutoFillSession();
    const result = fillLoginForm(message.payload || {});
    const success = Boolean(result.ok && result.matchedFields === result.totalFields && result.totalFields > 0);
    if (success) {
      stopAutoFill();
    }
    sendResponse(result);
    return true;
  }
  if (message?.type === 'APPLY_SITE_RULE') {
    resetAutoFillSession();
    const rule = normalizeStoredRule(window.location.hostname, message.payload || {});
    updateCachedRule(window.location.hostname, rule);
    const outcome = tryAutoFill(rule, { manual: true });
    if (!outcome.success && !autofillStopped && autofillAttemptCount < MAX_AUTOFILL_ATTEMPTS) {
      scheduleRetryAttempts();
      setupMutationObserver();
    }
    sendResponse(outcome);
    return true;
  }
  if (message?.type === 'INVALIDATE_RULE_CACHE') {
    resetAutoFillSession();
    invalidateRuleCache();
    beginAutoFillForCurrentPage();
    sendResponse({ ok: true });
    return true;
  }
  return false;
});

function requestToolbarIconRefresh() {
  browserApi.runtime.sendMessage({ type: 'REFRESH_TOOLBAR_ICON' }).catch(() => {});
}

browserApi.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.sites) {
    return;
  }

  const hostname = window.location.hostname.toLowerCase().trim();
  const sites = changes.sites.newValue || {};

  requestToolbarIconRefresh();

  if (!sites[hostname]) {
    invalidateRuleCache();
    resetAutoFillSession();
    stopAutoFill();
    return;
  }

  // Reload through loadRuleFromStorage so Keychain-backed secrets get resolved.
  invalidateRuleCache();
  resetAutoFillSession();
  beginAutoFillForCurrentPage();
});

function bootAutoFill() {
  lastAutoFillLocation = getLocationKey();
  installNavigationListeners();
  cachedHostname = window.location.hostname.toLowerCase().trim();
  requestToolbarIconRefresh();

  const start = () => beginAutoFillForCurrentPage();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}

if (globalThis.__AUTOLOGIN_TEST_MODE__) {
  globalThis.__autoLoginTestHooks = {
    detectLoginFields,
    normalizeStoredRule,
    tryAutoFill,
    getCachedRule,
    looksLikeOtpField,
    onLocationMaybeChanged,
    getAutoFillDiagnostics,
    getAutoFillState: () => ({ autofillAttemptCount, autofillStopped, lastAutoFillLocation }),
    setAutoFillState: (state) => {
      autofillAttemptCount = state.autofillAttemptCount;
      autofillStopped = state.autofillStopped;
      lastAutoFillLocation = state.lastAutoFillLocation;
    }
  };
} else {
  bootAutoFill();
}
})();
