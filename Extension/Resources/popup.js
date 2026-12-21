const browserApi = typeof browser !== 'undefined' ? browser : typeof chrome !== 'undefined' ? chrome : null;

const fieldListEl = document.getElementById('fieldList');
const addFieldButton = document.getElementById('addField');
const saveButton = document.getElementById('save');
const popupContextEl = document.getElementById('popupContext');
const popupStatusEl = document.getElementById('popupStatus');
const autoSubmitInput = document.getElementById('autoSubmit');
const autoFillStatusEl = document.getElementById('autoFillStatus');

let currentFields = [];
let currentRule = null;
let currentContextPromise = null;
let detectedFieldsPromise = null;
let autoFillDiagnostics = null;
let contentScriptReachable = false;

function setPopupStatus(message, isError = false) {
  popupStatusEl.textContent = message;
  popupStatusEl.classList.toggle('hidden', !message);
  popupStatusEl.classList.toggle('status-error', isError);
}

function tryGetHostname(url) {
  if (!url || !/^https?:/i.test(url)) {
    return '';
  }

  try {
    return (new URL(url).hostname || '').toLowerCase().trim();
  } catch (_error) {
    return '';
  }
}

function tryGetPathname(url) {
  if (!url || !/^https?:/i.test(url)) {
    return '';
  }

  try {
    return new URL(url).pathname || '';
  } catch (_error) {
    return '';
  }
}

async function getCurrentHostInfo() {
  if (currentContextPromise) {
    return currentContextPromise;
  }

  currentContextPromise = browserApi.tabs.query({ active: true, currentWindow: true }).then((tabs) => {
    const currentTab = tabs[0] || null;
    return {
      hostname: tryGetHostname(currentTab?.url),
      path: tryGetPathname(currentTab?.url),
      tabId: currentTab?.id || null
    };
  });

  return currentContextPromise;
}

async function loadRule(hostname) {
  const response = await browserApi.runtime.sendMessage({ type: 'GET_SITE_RULE', hostname });
  return response?.rule || null;
}

async function detectSiteFields() {
  if (!detectedFieldsPromise) {
    detectedFieldsPromise = getCurrentHostInfo()
      .then(({ tabId }) => browserApi.runtime.sendMessage({ type: 'DETECT_LOGIN_FIELDS', tabId }))
      .then((response) => {
        contentScriptReachable = Boolean(response?.ok);
        autoFillDiagnostics = response?.autoFillStatus || null;
        return response?.ok ? response.fields || [] : [];
      })
      .catch(() => []);
  }

  return detectedFieldsPromise;
}

function defaultFields() {
  return [
    { id: 'username', label: 'Username or email', value: '', type: 'text' },
    { id: 'password', label: 'Password', value: '', type: 'password' }
  ];
}

function normalizeFields(fields) {
  const safeFields = Array.isArray(fields)
    ? fields.map((field, index) => ({
        id: field?.id || `field-${index + 1}`,
        label: field?.label || `Field ${index + 1}`,
        value: field?.value || '',
        type: field?.type === 'password' ? 'password' : 'text',
        meaning: field?.meaning || (field?.type === 'password' ? 'password' : `text-${index + 1}`),
        position: field?.position || '',
        secretRef: field?.secretRef || ''
      }))
    : [];

  return safeFields.length ? safeFields : defaultFields().map((field) => ({ ...field, meaning: field.type === 'password' ? 'password' : 'username', position: '', secretRef: '' }));
}

function mergeDetectedFields(detectedFields, savedFields) {
  const normalizedDetected = Array.isArray(detectedFields) && detectedFields.length ? normalizeFields(detectedFields) : [];
  const normalizedSaved = Array.isArray(savedFields) && savedFields.length ? normalizeFields(savedFields) : [];

  if (!normalizedDetected.length) {
    return normalizedSaved.length ? normalizedSaved : normalizeFields([]);
  }

  if (!normalizedSaved.length) {
    return normalizedDetected;
  }

  const unusedSaved = [...normalizedSaved];
  const exactMatches = normalizedDetected.map((detected) => {
    const matchIndex = unusedSaved.findIndex(
      (saved) =>
        (saved.id && detected.id && saved.id === detected.id) ||
        (saved.meaning && detected.meaning && saved.meaning === detected.meaning)
    );
    return matchIndex >= 0 ? unusedSaved.splice(matchIndex, 1)[0] : null;
  });

  const merged = normalizedDetected.map((detected, index) => {
    let saved = exactMatches[index];

    // Positional fallback is safe only when the form has the same number of
    // fields. If a site adds a new leading field, assigning by position could
    // put a username (or worse, a password reference) into the wrong input.
    if (!saved && normalizedDetected.length === normalizedSaved.length) {
      const fallbackIndex = unusedSaved.findIndex((candidate) => candidate.type === detected.type);
      saved = fallbackIndex >= 0 ? unusedSaved.splice(fallbackIndex, 1)[0] : null;
    }

    return {
      ...detected,
      value: saved?.value || detected.value || '',
      secretRef: saved?.secretRef || detected.secretRef || ''
    };
  });

  // Keep configured fields that are temporarily absent on a multi-step page,
  // but do not duplicate them when the current page added extra fields.
  return normalizedDetected.length < normalizedSaved.length ? [...merged, ...unusedSaved] : merged;
}

function siteMatchPattern(hostname) {
  return `*://${hostname}/*`;
}

async function requestPersistentSiteAccess(hostname) {
  if (!browserApi.permissions?.contains) {
    return false;
  }

  const request = { origins: [siteMatchPattern(hostname)] };
  if (await browserApi.permissions.contains(request)) {
    return true;
  }

  try {
    return Boolean(await browserApi.permissions.request?.(request));
  } catch (_error) {
    return false;
  }
}

function createRevealButton(input) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'reveal-button';
  button.textContent = 'Show';
  button.setAttribute('aria-label', 'Show password');
  button.addEventListener('click', () => {
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    button.textContent = reveal ? 'Hide' : 'Show';
    button.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
  });
  return button;
}

function renderFields() {
  fieldListEl.innerHTML = '';

  currentFields.forEach((field, index) => {
    const wrapper = document.createElement('div');
    wrapper.className = 'field-group';

    const label = document.createElement('label');
    label.textContent = field.label;
    label.setAttribute('for', `popup-field-${index}`);
    label.dir = 'auto';

    const input = document.createElement('input');
    input.id = `popup-field-${index}`;
    input.type = field.type;
    input.dir = 'auto';
    input.placeholder = field.type === 'password' ? 'Stored in the macOS Keychain' : 'Enter value';
    input.value = field.value || '';
    input.addEventListener('input', (event) => {
      currentFields[index].value = event.target.value;
    });

    wrapper.append(label);

    if (field.type === 'password') {
      const inputWrap = document.createElement('div');
      inputWrap.className = 'password-input-wrap';
      inputWrap.append(input, createRevealButton(input));
      wrapper.append(inputWrap);
    } else {
      wrapper.append(input);
    }

    fieldListEl.appendChild(wrapper);
  });
}

function collectFields() {
  return currentFields.map((field) => ({
    id: field.id,
    label: field.label,
    value: field.value || '',
    type: field.type,
    meaning: field.meaning,
    position: field.position,
    secretRef: field.secretRef || ''
  }));
}

function addManualField() {
  const nextIndex = currentFields.length + 1;
  const passwordIndex = currentFields.findIndex((field) => field.type === 'password');
  const newField = {
    id: `field-${nextIndex}`,
    label: `Additional field ${nextIndex - 1}`,
    value: '',
    type: 'text',
    meaning: `text-${nextIndex}`,
    position: '',
    secretRef: ''
  };

  if (passwordIndex >= 0) {
    currentFields.splice(passwordIndex, 0, newField);
  } else {
    currentFields.push(newField);
  }

  renderFields();
}

function renderContext(hostname, loginPagePath) {
  if (!popupContextEl) {
    return;
  }

  popupContextEl.textContent = loginPagePath ? `${hostname} · fills only ${loginPagePath}` : hostname;
}

// Explains, for a site that already has saved credentials, what the last
// automatic attempt on this page did — so a page that was not filled is never
// a silent mystery.
function describeAutoFillStatus() {
  if (!contentScriptReachable) {
    return 'AutoLogin could not run on this page. In Safari, set website access for this site to Always Allow.';
  }

  if (!autoFillDiagnostics) {
    return '';
  }

  const parts = [`Last automatic attempt: ${autoFillDiagnostics.detail}`];
  const boot = autoFillDiagnostics.boot || {};
  if (boot.readyState && boot.readyState !== 'loading' && boot.msAfterNavigation > 3000) {
    parts.push(
      `AutoLogin was loaded into this page ${Math.round(boot.msAfterNavigation / 1000)} s after it opened, not while it was loading. If you reloaded the page after the last build, Safari is not injecting it automatically — check that website access is Always Allow.`
    );
  }

  return parts.join(' ');
}

function renderAutoFillStatus() {
  if (!autoFillStatusEl) {
    return;
  }

  const message = currentRule ? describeAutoFillStatus() : '';
  autoFillStatusEl.textContent = message;
  autoFillStatusEl.classList.toggle('hidden', !message);
}

async function populateFromRule(hostname) {
  const [rule, detectedFields] = await Promise.all([loadRule(hostname), detectSiteFields()]);
  currentRule = rule;
  currentFields = mergeDetectedFields(detectedFields, rule?.fields);
  autoSubmitInput.checked = rule?.autoSubmit !== false;
  renderContext(hostname, rule?.loginPagePath || '');
  renderAutoFillStatus();
  renderFields();
}

function disablePopup(message) {
  setPopupStatus(message, true);
  popupContextEl.textContent = '';
  saveButton.disabled = true;
  addFieldButton.disabled = true;
  fieldListEl.innerHTML = '';
}

async function saveRule() {
  saveButton.disabled = true;
  setPopupStatus('');

  try {
    const { hostname, path, tabId } = await getCurrentHostInfo();
    if (!hostname) {
      disablePopup('AutoLogin only works on regular web pages.');
      return;
    }

    const permissionGranted = await requestPersistentSiteAccess(hostname);
    if (!permissionGranted) {
      setPopupStatus(`In Safari's AutoLogin website-access menu, choose Always Allow for ${hostname}, then reopen the popup.`, true);
      saveButton.disabled = false;
      return;
    }

    // Keep an existing login-page path; otherwise pin the current page when it
    // shows a password field, so autofill stays limited to the login page.
    const detectedFields = await detectSiteFields();
    const detectedPassword = detectedFields.some((field) => field.type === 'password');
    const loginPagePath = currentRule?.loginPagePath || (detectedPassword ? path : '');

    const response = await browserApi.runtime.sendMessage({
      type: 'SAVE_SITE_RULE',
      hostname,
      tabId,
      fields: collectFields(),
      loginPagePath,
      autoSubmit: autoSubmitInput.checked
    });

    if (!response?.ok) {
      setPopupStatus(response?.message || 'Unable to save. Please try again.', true);
      saveButton.disabled = false;
      return;
    }

    window.close();
  } catch (error) {
    setPopupStatus(`Unable to save: ${error?.message || error}`, true);
    saveButton.disabled = false;
  }
}

async function init() {
  currentFields = defaultFields();
  renderFields();

  const { hostname, tabId } = await getCurrentHostInfo();
  if (!hostname) {
    disablePopup('AutoLogin only works on regular web pages. Open a website to save credentials.');
    return;
  }

  await populateFromRule(hostname);
  browserApi.runtime.sendMessage({ type: 'REFRESH_TOOLBAR_ICON', tabId, hostname }).catch(() => {});
}

browserApi.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== 'local' || !changes.sites) {
    return;
  }

  const { hostname } = await getCurrentHostInfo();
  if (hostname) {
    await populateFromRule(hostname);
  }
});

saveButton.addEventListener('click', saveRule);
addFieldButton.addEventListener('click', addManualField);
document.addEventListener('DOMContentLoaded', init);
