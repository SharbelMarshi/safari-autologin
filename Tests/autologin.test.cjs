const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const projectRoot = path.resolve(__dirname, '..');

function loadContentContext(document, options = {}) {
  const source = fs.readFileSync(path.join(projectRoot, 'Extension/Resources/content.js'), 'utf8');

  const context = vm.createContext({
    __AUTOLOGIN_TEST_MODE__: true,
    URL,
    console,
    document,
    window: {
      location: { href: 'https://example.com/login', hostname: 'example.com', pathname: '/login', protocol: 'https:' },
      addEventListener() {},
      clearTimeout() {},
      cancelAnimationFrame() {}
    },
    location: { href: 'https://example.com/login', hostname: 'example.com', pathname: '/login', protocol: 'https:' },
    browser: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: options.sendMessage || (async () => ({ ok: true, values: {} }))
      },
      storage: {
        local: { get: options.storageGet || (async () => ({ sites: {} })) },
        onChanged: { addListener() {} }
      }
    },
    chrome: undefined,
    CSS: { escape: (value) => String(value) },
    Event: class Event {},
    KeyboardEvent: class KeyboardEvent {},
    HTMLInputElement: class HTMLInputElement {},
    HTMLTextAreaElement: class HTMLTextAreaElement {},
    HTMLFormElement: class HTMLFormElement {},
    MutationObserver: class MutationObserver {}
  });

  vm.runInContext(source, context, { filename: 'content.js' });
  return context;
}

function makeField({ id, name, type = 'text', label, autocomplete = '', top }) {
  const attributes = { id, name, type, autocomplete };
  return {
    id,
    name,
    type,
    tagName: 'INPUT',
    disabled: false,
    readOnly: false,
    offsetParent: {},
    value: '',
    getAttribute(attribute) {
      return attributes[attribute] || '';
    },
    getClientRects() {
      return [{}];
    },
    getBoundingClientRect() {
      return { top, left: 10, width: 240, height: 32 };
    },
    closest(selector) {
      if (selector === 'label') return null;
      if (selector === 'form') return this.form || null;
      return null;
    },
    dispatchEvent() {},
    _label: label
  };
}

function selectorMatches(field, selector) {
  if (selector.includes(',')) {
    return selector.split(',').some((part) => selectorMatches(field, part.trim()));
  }
  if (selector === 'input') return true;
  if (selector === 'input[type="password"]' || selector === 'input[type="password"]') return field.type === 'password';
  if (selector.includes('autocomplete="current-password"') || selector.includes('autocomplete="password"')) {
    return field.autocomplete === 'current-password' || field.autocomplete === 'password';
  }
  if (selector.includes('autocomplete="new-password"')) return field.autocomplete === 'new-password';
  if (selector.includes('autocomplete="username"')) return field.autocomplete === 'username';
  if (selector.includes('autocomplete="email"')) return field.autocomplete === 'email';
  if (selector.includes('type="email"')) return field.type === 'email';
  if (selector.includes('type="text"')) return field.type === 'text';
  if (selector.includes('type="tel"')) return field.type === 'tel';
  if (selector.includes('type="number"')) return field.type === 'number';
  if (selector.includes('name*="user"')) return field.name.includes('user');
  if (selector.includes('name*="email"')) return field.name.includes('email');
  if (selector.includes('name*="login"')) return field.name.includes('login');
  if (selector.includes('id*="user"')) return field.id.includes('user');
  if (selector.includes('id*="email"')) return field.id.includes('email');
  if (selector.includes('id*="login"')) return field.id.includes('login');
  return false;
}

function makeThreeFieldDocument() {
  const fields = [
    makeField({ id: 'companyCode', name: 'companyCode', label: 'Organization code', top: 10 }),
    makeField({ id: 'userName', name: 'userName', label: 'User name', autocomplete: 'username', top: 50 }),
    makeField({ id: 'password', name: 'password', type: 'password', label: 'Password', autocomplete: 'current-password', top: 90 })
  ];
  const form = {
    getAttribute: () => '/login',
    querySelectorAll: (selector) => fields.filter((field) => selectorMatches(field, selector)),
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  };
  fields.forEach((field) => {
    field.form = form;
  });

  return {
    title: 'Sign in',
    body: { innerText: 'Sign in' },
    documentElement: {},
    getElementById: () => null,
    querySelector(selector) {
      const match = /^label\[for="(.+)"\]$/.exec(selector);
      if (match) {
        const field = fields.find((item) => item.id === match[1]);
        return field ? { textContent: field._label } : null;
      }
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      if (selector === 'form') return [form];
      return fields.filter((field) => selectorMatches(field, selector));
    }
  };
}

test('detects and names organization, username, and password fields', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const detected = vm.runInContext('__autoLoginTestHooks.detectLoginFields()', context);

  assert.equal(detected.length, 3);
  assert.deepEqual(
    Array.from(detected, (field) => ({ label: field.label, meaning: field.meaning, type: field.type })),
    [
      { label: 'Organization code', meaning: 'organization', type: 'text' },
      { label: 'User name', meaning: 'username', type: 'text' },
      { label: 'Password', meaning: 'password', type: 'password' }
    ]
  );
});

test('preserves a disabled per-site auto-submit preference', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const autoSubmit = vm.runInContext(
    `__autoLoginTestHooks.normalizeStoredRule('example.com', { fields: [], autoSubmit: false }).autoSubmit`,
    context
  );
  assert.equal(autoSubmit, false);
});

test('does not partially fill a rule while a Keychain secret is unresolved', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const result = vm.runInContext(
    `__autoLoginTestHooks.tryAutoFill({
      autoFill: true,
      fields: [
        { type: 'text', value: 'person@example.com' },
        { type: 'password', value: '', secretRef: 'secret-1' }
      ]
    })`,
    context
  );

  assert.equal(result.transient, true);
  assert.equal(result.success, false);
  assert.equal(vm.runInContext('__autoLoginTestHooks.getAutoFillState().autofillAttemptCount', context), 1);
});

test('reloads a transiently unresolved Keychain secret on the next attempt', async () => {
  let resolutionCount = 0;
  const storedRule = {
    fields: [
      { id: 'username', type: 'text', value: 'alice', meaning: 'username' },
      { id: 'password', type: 'password', value: '', secretRef: 'secret-1', meaning: 'password' }
    ],
    autoSubmit: true
  };
  const context = loadContentContext(makeThreeFieldDocument(), {
    storageGet: async () => ({ sites: { 'example.com': storedRule } }),
    sendMessage: async () => {
      resolutionCount += 1;
      return { ok: true, values: resolutionCount === 1 ? {} : { 'secret-1': 'resolved-password' } };
    }
  });

  const first = await vm.runInContext(`__autoLoginTestHooks.getCachedRule('example.com')`, context);
  const second = await vm.runInContext(`__autoLoginTestHooks.getCachedRule('example.com')`, context);

  assert.equal(first.fields[1].value, '');
  assert.equal(second.fields[1].value, 'resolved-password');
  assert.equal(resolutionCount, 2);
});

test('explains an unfilled page when the background script never answers', async () => {
  const storedRule = {
    fields: [
      { id: 'username', type: 'text', value: 'alice', meaning: 'username' },
      { id: 'password', type: 'password', value: '', secretRef: 'secret-1', meaning: 'password' }
    ]
  };
  const context = loadContentContext(makeThreeFieldDocument(), {
    storageGet: async () => ({ sites: { 'example.com': storedRule } }),
    sendMessage: async () => undefined
  });

  const status = await vm.runInContext(
    `__autoLoginTestHooks.getCachedRule('example.com').then((rule) => {
      __autoLoginTestHooks.tryAutoFill(rule);
      return __autoLoginTestHooks.getAutoFillDiagnostics();
    })`,
    context
  );

  assert.equal(status.code, 'password-unavailable');
  assert.match(status.detail, /background script gave no answer/);
});

test('explains a skipped page when the saved login path does not match', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const status = vm.runInContext(
    `__autoLoginTestHooks.tryAutoFill({
      autoFill: true,
      loginPagePath: '/account/sign-in',
      fields: [
        { type: 'text', value: 'alice' },
        { type: 'password', value: 'secret' }
      ]
    });
    __autoLoginTestHooks.getAutoFillDiagnostics()`,
    context
  );

  assert.equal(status.code, 'skipped');
  assert.match(status.detail, /\/login/);
  assert.match(status.detail, /\/account\/sign-in/);
});

test('resets the autofill session after single-page navigation', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  vm.runInContext(
    `__autoLoginTestHooks.setAutoFillState({
       lastAutoFillLocation: 'https://example.com/login',
       autofillAttemptCount: 3,
       autofillStopped: true
     });
     window.location.href = 'https://example.com/auth';
     __autoLoginTestHooks.onLocationMaybeChanged();`,
    context
  );

  const state = vm.runInContext('__autoLoginTestHooks.getAutoFillState()', context);
  assert.equal(state.lastAutoFillLocation, 'https://example.com/auth');
  assert.equal(state.autofillAttemptCount, 0);
  assert.equal(state.autofillStopped, false);
});

test('distinguishes organization codes from one-time-code fields', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const result = vm.runInContext(
    `[
      __autoLoginTestHooks.looksLikeOtpField({ name: 'companyCode', id: 'companyCode', autocomplete: '' }),
      __autoLoginTestHooks.looksLikeOtpField({ name: 'otpCode', id: 'otpCode', autocomplete: 'one-time-code' })
    ]`,
    context
  );
  assert.deepEqual(Array.from(result), [false, true]);
});

test('content script can execute twice without duplicate-variable errors', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const source = fs.readFileSync(path.join(projectRoot, 'Extension/Resources/content.js'), 'utf8');
  assert.doesNotThrow(() => vm.runInContext(source, context, { filename: 'content-second-injection.js' }));
  assert.equal(vm.runInContext('Boolean(__autoLoginTestHooks)', context), true);
});

test('content script exposes a refresh liveness ping', () => {
  let listener;
  const document = makeThreeFieldDocument();
  const source = fs.readFileSync(path.join(projectRoot, 'Extension/Resources/content.js'), 'utf8');
  const context = vm.createContext({
    __AUTOLOGIN_TEST_MODE__: true,
    URL,
    console,
    document,
    window: {
      location: { href: 'https://example.com/login', hostname: 'example.com', pathname: '/login', protocol: 'https:' },
      addEventListener() {},
      clearTimeout() {},
      cancelAnimationFrame() {}
    },
    browser: {
      runtime: {
        onMessage: { addListener(callback) { listener = callback; } },
        sendMessage: async () => ({})
      },
      storage: { local: { get: async () => ({ sites: {} }) }, onChanged: { addListener() {} } }
    },
    CSS: { escape: (value) => String(value) },
    Event: class Event {},
    KeyboardEvent: class KeyboardEvent {},
    HTMLInputElement: class HTMLInputElement {},
    HTMLTextAreaElement: class HTMLTextAreaElement {},
    HTMLFormElement: class HTMLFormElement {},
    MutationObserver: class MutationObserver {}
  });
  vm.runInContext(source, context, { filename: 'content.js' });

  let response;
  listener({ type: 'PING_AUTOLOGIN' }, {}, (value) => {
    response = value;
  });
  assert.equal(response.ok, true);
  assert.equal(response.hostname, 'example.com');
});

function loadPopupContext() {
  const source = fs.readFileSync(path.join(projectRoot, 'Extension/Resources/popup.js'), 'utf8');
  const element = () => ({
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {} },
    textContent: '',
    innerHTML: '',
    disabled: false
  });
  const elements = new Map();
  const context = vm.createContext({
    URL,
    console,
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
      addEventListener() {},
      createElement: element
    },
    window: { close() {} },
    browser: {
      tabs: { query: async () => [] },
      permissions: { request: async () => true },
      runtime: { sendMessage: async () => ({}) },
      storage: { onChanged: { addListener() {} } }
    },
    chrome: undefined
  });
  vm.runInContext(source, context, { filename: 'popup.js' });
  return context;
}

test('does not shift saved credentials when a site adds a third field', () => {
  const context = loadPopupContext();
  const merged = vm.runInContext(
    `mergeDetectedFields(
      [
        { id: 'company', label: 'Company', type: 'text', meaning: 'organization' },
        { id: 'login', label: 'User name', type: 'text', meaning: 'username' },
        { id: 'pass', label: 'Password', type: 'password', meaning: 'password' }
      ],
      [
        { id: 'old-login', label: 'Username', value: 'alice', type: 'text', meaning: 'username' },
        { id: 'old-pass', label: 'Password', value: 'secret', secretRef: 'ref-1', type: 'password', meaning: 'password' }
      ]
    )`,
    context
  );

  assert.equal(merged.length, 3);
  assert.equal(merged[0].value, '');
  assert.equal(merged[1].value, 'alice');
  assert.equal(merged[2].value, 'secret');
  assert.equal(merged[2].secretRef, 'ref-1');
});

function loadBackgroundContext(options = {}) {
  const source = fs.readFileSync(path.join(projectRoot, 'Extension/Resources/background.js'), 'utf8');
  const storage = { ...(options.initialStorage || {}) };
  let messageListener;
  const context = vm.createContext({
    URL,
    console,
    crypto: { randomUUID: () => 'new-secret-ref' },
    browser: {
      action: { setIcon: async () => {} },
      permissions: {
        contains: async () => false,
        remove: async () => true
      },
      runtime: {
        getURL: () => 'safari-web-extension://autologin/',
        sendNativeMessage: options.sendNativeMessage || (async () => ({ ok: false })),
        onMessage: { addListener(callback) { messageListener = callback; } },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} }
      },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        unregisterContentScripts: async () => {},
        executeScript: async () => {}
      },
      storage: {
        local: {
          async get(key) {
            if (key === null) return { ...storage };
            if (Array.isArray(key)) return Object.fromEntries(key.filter((item) => item in storage).map((item) => [item, storage[item]]));
            return key in storage ? { [key]: storage[key] } : {};
          },
          async set(values) {
            Object.assign(storage, values);
          },
          async remove(keys) {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete storage[key];
          }
        }
      },
      tabs: {
        onActivated: { addListener() {} },
        onUpdated: { addListener() {} },
        sendMessage: options.tabsSendMessage || (async () => ({})),
        get: options.tabsGet || (async () => ({}))
      }
    },
    chrome: undefined
  });

  vm.runInContext(source, context, { filename: 'background.js' });
  context.__messageListener = messageListener;
  return context;
}

test('rejects password saves when Keychain storage fails', async () => {
  const context = loadBackgroundContext();
  await assert.rejects(
    vm.runInContext(
      `protectSecretFields([{ id: 'password', label: 'Password', type: 'password', value: 'secret' }], [])`,
      context
    ),
    /Keychain/
  );
});

test('resolves refresh-time secrets when Safari omits sender URL metadata', async () => {
  const context = loadBackgroundContext({
    initialStorage: {
      sites: {
        'example.com': {
          fields: [
            { id: 'username', type: 'text', value: 'alice' },
            { id: 'password', type: 'password', value: '', secretRef: 'ref-1' }
          ]
        }
      }
    },
    sendNativeMessage: async (_applicationId, payload) =>
      payload.action === 'get-secrets'
        ? { ok: true, values: { 'ref-1': 'resolved-password' } }
        : { ok: true }
  });

  const response = await new Promise((resolve) => {
    context.__messageListener(
      { type: 'RESOLVE_SECRETS', hostname: 'example.com', refs: ['ref-1'] },
      { tab: { id: 42 } },
      resolve
    );
  });

  assert.equal(response.ok, true);
  assert.equal(response.values['ref-1'], 'resolved-password');
});

test('refresh applies the fully resolved saved rule through the working manual path', async () => {
  const sentMessages = [];
  const context = loadBackgroundContext({
    initialStorage: {
      sites: {
        'example.com': {
          hostname: 'example.com',
          loginPagePath: '/login',
          autoFill: true,
          autoSubmit: true,
          fields: [
            { id: 'username', type: 'text', value: 'alice', meaning: 'username' },
            { id: 'password', type: 'password', value: '', secretRef: 'ref-1', meaning: 'password' }
          ]
        }
      }
    },
    sendNativeMessage: async (_applicationId, payload) =>
      payload.action === 'get-secrets'
        ? { ok: true, values: { 'ref-1': 'resolved-password' } }
        : { ok: true },
    tabsGet: async () => ({ id: 42, url: 'https://example.com/login' }),
    tabsSendMessage: async (_tabId, message) => {
      sentMessages.push(message);
      return message.type === 'PING_AUTOLOGIN' ? { ok: true } : { success: true };
    }
  });

  await vm.runInContext(
    `ensureAutoLoginLoadedForTab({ id: 42, url: 'https://example.com/login' })`,
    context
  );

  const applyMessage = sentMessages.find((message) => message.type === 'APPLY_SITE_RULE');
  assert.ok(applyMessage);
  assert.equal(applyMessage.payload.fields[0].value, 'alice');
  assert.equal(applyMessage.payload.fields[1].value, 'resolved-password');
  assert.equal(applyMessage.payload.autoSubmit, true);
});

test('manifest declares persistent access with a refresh-safe content script', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'Extension/Resources/manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.3');
  assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*']);
  assert.equal('optional_host_permissions' in manifest, false);
  assert.equal(manifest.permissions.includes('activeTab'), false);
  assert.deepEqual(manifest.content_scripts[0].matches, ['http://*/*', 'https://*/*']);
  assert.deepEqual(manifest.content_scripts[0].js, ['content.js']);
  assert.equal(manifest.content_scripts[0].run_at, 'document_start');
  assert.ok(manifest.permissions.includes('scripting'));
});
