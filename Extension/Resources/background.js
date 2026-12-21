const browserApi = typeof browser !== 'undefined' ? browser : typeof chrome !== 'undefined' ? chrome : null;
const actionApi = browserApi?.action || browserApi?.browserAction;

if (!browserApi) {
  throw new Error('AutoLogin could not access the Safari WebExtension API.');
}
const STORAGE_KEY = 'sites';
const SCHEMA_VERSION_KEY = 'schemaVersion';
const CURRENT_SCHEMA_VERSION = 2;
const STORAGE_KEYS = [STORAGE_KEY, SCHEMA_VERSION_KEY];
const NATIVE_APP_ID = 'Sharbel.AutoLogin.Extension';
const CONTENT_SCRIPT_ID_PREFIX = 'autologin_site_';
const injectedTabPromises = new Map();
const refreshApplyTimers = new Map();
const REFRESH_APPLY_RETRY_DELAYS = [250, 750, 1500, 3000, 6000, 10000];
const ICON_ACTIVE = {
  18: 'images/toolbar-icon-18.png',
  36: 'images/toolbar-icon-36.png',
  48: 'images/toolbar-icon-48.png'
};
const ICON_INACTIVE = {
  18: 'images/toolbar-icon-inactive-18.png',
  36: 'images/toolbar-icon-inactive-36.png',
  48: 'images/toolbar-icon-inactive-48.png'
};
function getStorage() {
  return browserApi.storage.local;
}

// --- Keychain bridge (secrets live in the macOS Keychain via the native
// extension handler; extension storage only holds opaque secretRef ids) ---

async function nativeRequest(payload) {
  if (typeof browserApi.runtime?.sendNativeMessage !== 'function') {
    return null;
  }

  try {
    const response = await browserApi.runtime.sendNativeMessage(NATIVE_APP_ID, payload);
    return response?.ok ? response : null;
  } catch (_error) {
    return null;
  }
}

function makeSecretRef() {
  return globalThis.crypto?.randomUUID?.() || `ref-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function storeSecret(secretRef, value) {
  return Boolean(await nativeRequest({ action: 'set-secret', id: secretRef, value }));
}

async function resolveSecrets(secretRefs) {
  if (!secretRefs.length) {
    return {};
  }

  const response = await nativeRequest({ action: 'get-secrets', ids: secretRefs });
  return response?.values || {};
}

async function deleteSecretsByRefs(secretRefs) {
  if (secretRefs.length) {
    await nativeRequest({ action: 'delete-secrets', ids: secretRefs });
  }
}

async function deleteAllSecrets() {
  await nativeRequest({ action: 'delete-all-secrets' });
}

function collectSecretRefs(rule) {
  return (rule?.fields || []).map((field) => field?.secretRef).filter(Boolean);
}

async function protectSecretFields(fields, previousFields) {
  const previousRefs = new Map(
    (previousFields || [])
      .filter((field) => field?.secretRef)
      .map((field) => [field.id, field.secretRef])
  );

  const protectedFields = [];
  for (const field of fields) {
    if (field.type !== 'password') {
      protectedFields.push({ ...field, secretRef: '' });
      continue;
    }

    if (!field.value) {
      // No new value entered: keep whatever secret this field already had.
      protectedFields.push({ ...field, secretRef: field.secretRef || previousRefs.get(field.id) || '' });
      continue;
    }

    const secretRef = field.secretRef || previousRefs.get(field.id) || makeSecretRef();
    if (await storeSecret(secretRef, field.value)) {
      protectedFields.push({ ...field, value: '', secretRef });
    } else {
      throw new Error('The password could not be saved to the macOS Keychain. No credentials were stored.');
    }
  }

  return protectedFields;
}

async function resolveRuleSecretsForUi(rule) {
  const pending = (rule?.fields || []).filter((field) => field.secretRef && !field.value);
  if (!pending.length) {
    return rule;
  }

  const values = await resolveSecrets(pending.map((field) => field.secretRef));
  return {
    ...rule,
    fields: rule.fields.map((field) =>
      field.secretRef && !field.value ? { ...field, value: values[field.secretRef] || '' } : field
    )
  };
}

async function migrateStoredData() {
  try {
    const storage = getStorage();
    const data = await storage.get(STORAGE_KEYS);
    const sites = data[STORAGE_KEY] || {};
    let changed = false;
    let plaintextRemains = false;

    for (const rule of Object.values(sites)) {
      const fields = Array.isArray(rule?.fields) ? rule.fields : [];
      for (const field of fields) {
        if (field?.type !== 'password' || !field.value) {
          continue;
        }

        const secretRef = field.secretRef || makeSecretRef();
        if (await storeSecret(secretRef, field.value)) {
          field.secretRef = secretRef;
          field.value = '';
          changed = true;
        } else {
          plaintextRemains = true;
        }
      }
    }

    if (changed) {
      await storage.set({ [STORAGE_KEY]: sites });
    }

    // Only stamp the schema version once every password made it into the
    // Keychain, so a failed native connection is retried on the next launch.
    if (!plaintextRemains && data[SCHEMA_VERSION_KEY] !== CURRENT_SCHEMA_VERSION) {
      await storage.set({ [SCHEMA_VERSION_KEY]: CURRENT_SCHEMA_VERSION });
    }
  } catch (error) {
    console.error('AutoLogin migration error', error);
  }
}

function isTrustedUiSender(sender) {
  if (!sender) {
    return false;
  }

  if (sender.url) {
    const base = browserApi.runtime.getURL('');
    return Boolean(base) && sender.url.startsWith(base);
  }

  return !sender.tab;
}

function normalizeHostname(hostname) {
  return (hostname || '').toLowerCase().trim();
}

function siteMatchPattern(hostname) {
  return `*://${normalizeHostname(hostname)}/*`;
}

function siteContentScriptId(hostname) {
  let hash = 2166136261;
  for (const character of normalizeHostname(hostname)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }

  const slug = normalizeHostname(hostname).replace(/[^a-z0-9]/g, '_').slice(0, 48) || 'site';
  return `${CONTENT_SCRIPT_ID_PREFIX}${slug}_${(hash >>> 0).toString(36)}`;
}

async function hasSitePermission(hostname) {
  if (!hostname || !browserApi.permissions?.contains) {
    return false;
  }

  return browserApi.permissions.contains({ origins: [siteMatchPattern(hostname)] });
}

async function getRegisteredAutoLoginScripts() {
  if (!browserApi.scripting?.getRegisteredContentScripts) {
    return [];
  }

  const scripts = await browserApi.scripting.getRegisteredContentScripts();
  return scripts.filter((script) => script.id?.startsWith(CONTENT_SCRIPT_ID_PREFIX));
}

async function unregisterSiteContentScript(hostname) {
  if (!browserApi.scripting?.unregisterContentScripts) {
    return;
  }

  const id = siteContentScriptId(hostname);
  const registered = await getRegisteredAutoLoginScripts();
  if (registered.some((script) => script.id === id)) {
    await browserApi.scripting.unregisterContentScripts({ ids: [id] });
  }
}

async function removeSitePermission(hostname) {
  try {
    await unregisterSiteContentScript(hostname);
  } catch (error) {
    console.error(`AutoLogin could not unregister ${hostname}`, error);
  }
}

async function syncRegisteredContentScripts() {
  if (!browserApi.scripting?.unregisterContentScripts) {
    return;
  }

  // Version 0.1.4 briefly used dynamic registrations. Safari could retain
  // those alongside the manifest script, causing duplicate injections. The
  // manifest content script is more reliable on refresh and remains gated by
  // Safari's website-access choice.
  const registered = await getRegisteredAutoLoginScripts();
  const ids = registered.map((script) => script.id);
  if (ids.length) {
    await browserApi.scripting.unregisterContentScripts({ ids });
  }
}

async function ensureContentScriptInTab(tabId) {
  if (!tabId || !browserApi.scripting?.executeScript) {
    return;
  }

  if (!injectedTabPromises.has(tabId)) {
    injectedTabPromises.set(
      tabId,
      browserApi.scripting
        .executeScript({ target: { tabId }, files: ['content.js'] })
        .finally(() => injectedTabPromises.delete(tabId))
    );
  }

  await injectedTabPromises.get(tabId);
}

async function sendContentMessage(tabId, message) {
  try {
    return await browserApi.tabs.sendMessage(tabId, message);
  } catch (_error) {
    // The document_start script may still be finishing its listener setup.
    // Retry once before a fallback injection to avoid duplicates.
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      return await browserApi.tabs.sendMessage(tabId, message);
    } catch (_retryError) {
      await ensureContentScriptInTab(tabId);
      return browserApi.tabs.sendMessage(tabId, message);
    }
  }
}

async function ensureAutoLoginLoadedForTab(tab) {
  const hostname = tryGetHostname(tab?.url || '');
  if (!tab?.id || !hostname || !(await hostnameHasSavedRule(hostname))) {
    return;
  }

  let contentReady = false;
  try {
    const response = await browserApi.tabs.sendMessage(tab.id, { type: 'PING_AUTOLOGIN' });
    if (response?.ok) {
      contentReady = true;
    }
  } catch (_error) {
    // Safari occasionally skips a manifest content script after an extension
    // update. Host permission is persistent, so explicitly inject the same
    // guarded script; its boot path performs the normal automatic fill.
  }

  if (!contentReady) {
    try {
      await ensureContentScriptInTab(tab.id);
    } catch (error) {
      console.error(`AutoLogin could not load on ${hostname}`, error);
      return;
    }
  }

  await applySavedRuleAfterRefresh(tab, hostname, 0);
}

function clearRefreshApplyTimer(tabId) {
  const timer = refreshApplyTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    refreshApplyTimers.delete(tabId);
  }
}

function ruleStillHasUnresolvedSecrets(rule) {
  return Boolean(rule?.fields?.some((field) => field.secretRef && !field.value));
}

async function applySavedRuleAfterRefresh(tab, hostname, attempt) {
  try {
    const liveTab = await browserApi.tabs.get(tab.id);
    if (tryGetHostname(liveTab?.url || '') !== hostname) {
      clearRefreshApplyTimer(tab.id);
      return;
    }
    tab = liveTab;
  } catch (_error) {
    clearRefreshApplyTimer(tab.id);
    return;
  }

  const rule = await getSiteRule(hostname);
  if (!rule) {
    clearRefreshApplyTimer(tab.id);
    return;
  }

  const savedPath = normalizeLoginPagePath(rule.loginPagePath);
  if (savedPath) {
    try {
      if (new URL(tab.url).pathname !== (savedPath.startsWith('/') ? savedPath : `/${savedPath}`)) {
        clearRefreshApplyTimer(tab.id);
        return;
      }
    } catch (_error) {
      return;
    }
  }

  const resolvedRule = await resolveRuleSecretsForUi(rule);
  if (ruleStillHasUnresolvedSecrets(resolvedRule)) {
    const delay = REFRESH_APPLY_RETRY_DELAYS[attempt];
    if (delay !== undefined) {
      clearRefreshApplyTimer(tab.id);
      refreshApplyTimers.set(
        tab.id,
        setTimeout(() => {
          refreshApplyTimers.delete(tab.id);
          applySavedRuleAfterRefresh(tab, hostname, attempt + 1).catch((error) => {
            console.error(`AutoLogin refresh retry failed on ${hostname}`, error);
          });
        }, delay)
      );
    }
    return;
  }

  clearRefreshApplyTimer(tab.id);
  try {
    await sendContentMessage(tab.id, { type: 'APPLY_SITE_RULE', payload: resolvedRule });
  } catch (error) {
    console.error(`AutoLogin could not apply the saved rule on ${hostname}`, error);
  }
}

function getDefaultSiteRule(hostname) {
  return {
    fields: [
      { id: 'username', label: 'Username or email', value: '', type: 'text' },
      { id: 'password', label: 'Password', value: '', type: 'password' }
    ],
    loginPagePath: '',
    autoFill: true,
    autoSubmit: true,
    updatedAt: new Date().toISOString()
  };
}

function normalizeLoginPagePath(path) {
  return String(path || '').trim();
}

function sanitizeFields(fields) {
  const safeFields = Array.isArray(fields)
    ? fields
        .map((field, index) => ({
          id: field?.id || `field-${index + 1}`,
          label: (field?.label || `Field ${index + 1}`).trim(),
          value: String(field?.value || ''),
          type: field?.type === 'password' ? 'password' : 'text',
          meaning: String(field?.meaning || (field?.type === 'password' ? 'password' : `text-${index + 1}`)),
          position: String(field?.position || ''),
          secretRef: typeof field?.secretRef === 'string' ? field.secretRef : ''
        }))
        .filter((field) => field.label)
    : [];

  if (safeFields.length) {
    return safeFields;
  }

  return getDefaultSiteRule('').fields;
}

function normalizeSiteRule(hostname, rule) {
  if (!rule) {
    return null;
  }

  const fallback = getDefaultSiteRule(hostname);
  const fields = sanitizeFields(
    rule.fields ||
      [
        { id: 'username', label: 'Username or email', value: rule.username || '', type: 'text' },
        { id: 'password', label: 'Password', value: rule.password || '', type: 'password' }
      ]
  );

  return {
    ...fallback,
    ...rule,
    hostname,
    fields,
    loginPagePath: normalizeLoginPagePath(rule.loginPagePath),
    autoFill: true,
    autoSubmit: rule.autoSubmit !== false
  };
}

async function getSites() {
  const storage = getStorage();
  const result = await storage.get(STORAGE_KEY);
  const rawSites = result[STORAGE_KEY] || {};
  const sites = {};

  Object.entries(rawSites).forEach(([hostname, rule]) => {
    const normalized = normalizeSiteRule(hostname, rule);
    if (normalized) {
      sites[hostname] = normalized;
    }
  });

  return sites;
}

async function getRawSites() {
  const storage = getStorage();
  const result = await storage.get(STORAGE_KEY);
  return result[STORAGE_KEY] || {};
}

async function writeSites(sites) {
  const storage = getStorage();
  if (!sites || Object.keys(sites).length === 0) {
    await storage.remove(STORAGE_KEY);
    return {};
  }

  await storage.set({ [STORAGE_KEY]: sites });
  return getSites();
}

async function getSite(hostname) {
  const rawSites = await getRawSites();
  return normalizeSiteRule(hostname, rawSites[hostname]);
}

async function saveSite(hostname, payload) {
  const rawSites = await getRawSites();
  const previousSecretRefs = new Set(collectSecretRefs(rawSites[hostname]));
  const normalized = normalizeSiteRule(hostname, {
    ...payload,
    updatedAt: new Date().toISOString()
  });
  rawSites[hostname] = normalized;
  const verifiedSites = await writeSites(rawSites);
  const saved = verifiedSites[hostname] || null;

  if (saved) {
    const savedSecretRefs = new Set(collectSecretRefs(saved));
    await deleteSecretsByRefs([...previousSecretRefs].filter((ref) => !savedSecretRefs.has(ref)));
  }

  return saved;
}

async function deleteSite(hostname) {
  const rawSites = await getRawSites();
  await deleteSecretsByRefs(collectSecretRefs(rawSites[hostname]));
  delete rawSites[hostname];
  const verifiedSites = await writeSites(rawSites);
  return {
    ok: true,
    deletedHostname: hostname,
    verified: !Object.prototype.hasOwnProperty.call(verifiedSites, hostname),
    remainingHostnames: Object.keys(verifiedSites),
    remainingCount: Object.keys(verifiedSites).length
  };
}

async function clearAllSites() {
  const hostnames = Object.keys(await getRawSites());
  await deleteAllSecrets();
  await writeSites({});
  await Promise.all(hostnames.map((hostname) => removeSitePermission(hostname)));
  const verifiedSites = await getSites();
  return {
    ok: true,
    verified: Object.keys(verifiedSites).length === 0,
    remainingHostnames: [],
    remainingCount: 0
  };
}

async function clearExtensionData() {
  const hostnames = Object.keys(await getRawSites());
  await deleteAllSecrets();
  const storage = getStorage();
  await storage.remove(STORAGE_KEYS);
  await Promise.all(hostnames.map((hostname) => removeSitePermission(hostname)));
  const after = await storage.get(null);
  const remainingKeys = Object.keys(after);
  return {
    ok: true,
    verified: STORAGE_KEYS.every((key) => !(key in after)),
    remainingKeys
  };
}

async function getSiteRule(hostname) {
  return getSite(hostname);
}

async function getAllSiteRules() {
  return getSites();
}

async function resolveTabId(message, sender) {
  if (message?.tabId) {
    return message.tabId;
  }

  if (sender.tab?.id) {
    return sender.tab.id;
  }

  return null;
}

function tryGetHostname(url) {
  if (!url || !/^https?:/i.test(url)) {
    return '';
  }

  try {
    return normalizeHostname(new URL(url).hostname);
  } catch (_error) {
    return '';
  }
}

async function hostnameHasSavedRule(hostname) {
  if (!hostname) {
    return false;
  }

  const rawSites = await getRawSites();
  return Object.prototype.hasOwnProperty.call(rawSites, hostname);
}

async function updateToolbarIconForTab(tab, hostnameHint) {
  if (!tab?.id || !actionApi?.setIcon) {
    return;
  }

  const hostname = hostnameHint || tryGetHostname(tab.url);
  const active = await hostnameHasSavedRule(hostname);
  const path = active ? ICON_ACTIVE : ICON_INACTIVE;

  try {
    await actionApi.setIcon({ tabId: tab.id, path });
  } catch (_error) {
    // Per-tab icons are optional; keep the manifest default icon instead.
  }
}

browserApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = async () => {
    switch (message?.type) {
      case 'SAVE_SITE_RULE': {
        if (!isTrustedUiSender(sender)) {
          return { ok: false, message: 'Not allowed.' };
        }
        const hostname = normalizeHostname(message.hostname || '');
        if (!hostname) {
          return { ok: false, message: 'No hostname provided.' };
        }

        if (!(await hasSitePermission(hostname))) {
          return {
            ok: false,
            message: `Allow persistent website access for ${hostname} before saving credentials.`
          };
        }

        const plainFields = sanitizeFields(message.fields);
        const previousRule = (await getRawSites())[hostname];
        let protectedFields;
        try {
          protectedFields = await protectSecretFields(plainFields, previousRule?.fields);
        } catch (error) {
          if (!previousRule) {
            await removeSitePermission(hostname);
          }
          return { ok: false, message: error?.message || 'The password could not be stored securely.' };
        }

        let saved;
        try {
          saved = await saveSite(hostname, {
            fields: protectedFields,
            loginPagePath: normalizeLoginPagePath(message.loginPagePath),
            autoFill: true,
            autoSubmit: message.autoSubmit !== false
          });
        } catch (error) {
          const previousRefs = new Set(collectSecretRefs(previousRule));
          await deleteSecretsByRefs(collectSecretRefs({ fields: protectedFields }).filter((ref) => !previousRefs.has(ref)));
          throw error;
        }

        await updateToolbarIconForTab(
          message.tabId ? { id: message.tabId } : sender.tab,
          hostname
        );

        const tabId = message.tabId || sender.tab?.id || null;
        if (tabId && saved) {
          try {
            await sendContentMessage(tabId, {
              type: 'APPLY_SITE_RULE',
              // Send the plaintext values for the immediate fill; storage only
              // keeps the Keychain references.
              payload: { ...saved, fields: plainFields }
            });
          } catch (_error) {
            // Content script may not be injected on this tab yet.
          }
        }

        return { ok: true, message: 'Saved site rule.', rule: saved };
      }
      case 'REFRESH_TOOLBAR_ICON': {
        const tabId = message.tabId || sender.tab?.id || null;
        if (!tabId) {
          return { ok: false, message: 'No tab to update.' };
        }

        const hostname = normalizeHostname(message.hostname || '') || tryGetHostname(sender.tab?.url);
        await updateToolbarIconForTab({ id: tabId, url: sender.tab?.url || '' }, hostname);
        return { ok: true };
      }
      case 'RESOLVE_SECRETS': {
        const requestedRefs = Array.isArray(message.refs)
          ? message.refs.filter((ref) => typeof ref === 'string' && ref)
          : [];

        let allowedRefs = requestedRefs;
        if (!isTrustedUiSender(sender)) {
          // Content scripts only get the secrets saved for their own hostname.
          // Safari may omit sender.tab.url for an automatically injected
          // content script even when website access is granted. In that case,
          // use the hostname supplied by our isolated content script. Web page
          // JavaScript cannot call this extension-only runtime API.
          const claimedHostname = normalizeHostname(message.hostname || '');
          const senderHostname = tryGetHostname(sender.tab?.url || sender.url || sender.origin || '');
          if (!claimedHostname || (senderHostname && senderHostname !== claimedHostname)) {
            return {
              ok: false,
              values: {},
              reason: `the page reported "${claimedHostname}" but the tab is on "${senderHostname}"`
            };
          }

          const rawSites = await getRawSites();
          const ruleRefs = new Set(collectSecretRefs(rawSites[senderHostname || claimedHostname]));
          allowedRefs = requestedRefs.filter((ref) => ruleRefs.has(ref));
        }

        // Report where a lookup failed so the content script can explain an
        // unfilled page instead of giving up silently.
        const native = allowedRefs.length
          ? await nativeRequest({ action: 'get-secrets', ids: allowedRefs })
          : { values: {} };
        return {
          ok: true,
          values: native?.values || {},
          native: native ? 'ok' : 'unavailable',
          unknownRefs: requestedRefs.length - allowedRefs.length
        };
      }
      case 'FILL_NOW': {
        const tabId = await resolveTabId(message, sender);
        if (!tabId) {
          return { ok: false, message: 'No active tab.' };
        }
        return sendContentMessage(tabId, { type: 'FILL_NOW', payload: message.payload });
      }
      case 'INVALIDATE_RULE_CACHE': {
        const tabId = await resolveTabId(message, sender);
        if (!tabId) {
          return { ok: false, message: 'No active tab.' };
        }
        return sendContentMessage(tabId, { type: 'INVALIDATE_RULE_CACHE' });
      }
      case 'DETECT_LOGIN_FIELDS': {
        const tabId = await resolveTabId(message, sender);
        if (!tabId) {
          return { ok: false, message: 'No active tab.' };
        }
        return sendContentMessage(tabId, { type: 'DETECT_LOGIN_FIELDS' });
      }
      case 'GET_SITE_RULE': {
        if (!isTrustedUiSender(sender)) {
          return { ok: false, message: 'Not allowed.', rule: null };
        }
        const hostname = normalizeHostname(message.hostname || '');
        const rule = await getSiteRule(hostname);
        // Only the extension's own pages get secrets resolved for editing.
        const resolved = rule && isTrustedUiSender(sender) ? await resolveRuleSecretsForUi(rule) : rule;
        return { ok: true, rule: resolved };
      }
      case 'GET_ALL_SITE_RULES': {
        if (!isTrustedUiSender(sender)) {
          return { ok: false, message: 'Not allowed.', rules: {} };
        }
        const rules = await getAllSiteRules();
        return { ok: true, rules };
      }
      case 'DELETE_SITE_RULE': {
        if (!isTrustedUiSender(sender)) {
          return { ok: false, message: 'Not allowed.' };
        }
        const hostname = normalizeHostname(message.hostname || '');
        if (!hostname) {
          return { ok: false, message: 'No hostname provided.' };
        }
        const deletionResult = await deleteSite(hostname);
        await removeSitePermission(hostname);
        return {
          ...deletionResult,
          message: deletionResult.verified ? 'Deleted site rule.' : 'Could not verify deletion.'
        };
      }
      case 'CLEAR_ALL_SITE_RULES': {
        if (!isTrustedUiSender(sender)) {
          return { ok: false, message: 'Not allowed.' };
        }
        const clearResult = await clearAllSites();
        return {
          ...clearResult,
          message: clearResult.verified ? 'Cleared all site rules.' : 'Could not verify clearing site rules.'
        };
      }
      case 'RESET_EXTENSION_DATA': {
        if (!isTrustedUiSender(sender)) {
          return { ok: false, message: 'Not allowed.' };
        }
        const resetResult = await clearExtensionData();
        return {
          ...resetResult,
          message: resetResult.verified ? 'Reset extension data.' : 'Could not verify extension data reset.'
        };
      }
      default:
        return { ok: false, message: 'Unknown action.' };
    }
  };

  handler().then((result) => sendResponse(result)).catch((error) => {
    console.error('AutoLogin background error', error);
    sendResponse({ ok: false, message: 'Background error.', error: String(error) });
  });

  return true;
});

if (browserApi.tabs?.onActivated) {
  browserApi.tabs.onActivated.addListener(async ({ tabId }) => {
    try {
      const tab = await browserApi.tabs.get(tabId);
      await updateToolbarIconForTab(tab);
    } catch (_error) {
      // The tab may already be gone or inaccessible.
    }
  });
}

if (browserApi.tabs?.onUpdated) {
  browserApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === 'complete') {
      updateToolbarIconForTab(tab);
    }

    if (changeInfo.status === 'complete') {
      ensureAutoLoginLoadedForTab({ ...tab, id: tabId });
    }
  });
}

if (browserApi.runtime?.onInstalled) {
  browserApi.runtime.onInstalled.addListener(() => {
    syncRegisteredContentScripts().catch((error) => console.error('AutoLogin script registration error', error));
  });
}

if (browserApi.runtime?.onStartup) {
  browserApi.runtime.onStartup.addListener(() => {
    syncRegisteredContentScripts().catch((error) => console.error('AutoLogin script registration error', error));
  });
}

Promise.all([migrateStoredData(), syncRegisteredContentScripts()]).catch((error) => {
  console.error('AutoLogin startup error', error);
});
