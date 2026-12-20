const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const projectRoot = path.resolve(__dirname, '..');

function loadContentContext(document, options = {}) {
  const source = fs
    .readFileSync(path.join(projectRoot, 'Extension/Resources/content.js'), 'utf8')
    .replace(/\nbootAutoFill\(\);\s*$/, '\n');

  const context = vm.createContext({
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
  const detected = vm.runInContext('detectLoginFields()', context);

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
    `normalizeStoredRule('example.com', { fields: [], autoSubmit: false }).autoSubmit`,
    context
  );
  assert.equal(autoSubmit, false);
});

test('does not partially fill a rule while a Keychain secret is unresolved', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const result = vm.runInContext(
    `tryAutoFill({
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
  assert.equal(vm.runInContext('autofillAttemptCount', context), 1);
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

  const first = await vm.runInContext(`getCachedRule('example.com')`, context);
  const second = await vm.runInContext(`getCachedRule('example.com')`, context);

  assert.equal(first.fields[1].value, '');
  assert.equal(second.fields[1].value, 'resolved-password');
  assert.equal(resolutionCount, 2);
});

test('resets the autofill session after single-page navigation', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  vm.runInContext(
    `lastAutoFillLocation = 'https://example.com/login';
     autofillAttemptCount = 3;
     autofillStopped = true;
     window.location.href = 'https://example.com/auth';
     onLocationMaybeChanged();`,
    context
  );

  assert.equal(vm.runInContext('lastAutoFillLocation', context), 'https://example.com/auth');
  assert.equal(vm.runInContext('autofillAttemptCount', context), 0);
  assert.equal(vm.runInContext('autofillStopped', context), false);
});

test('distinguishes organization codes from one-time-code fields', () => {
  const context = loadContentContext(makeThreeFieldDocument());
  const result = vm.runInContext(
    `[
      looksLikeOtpField({ name: 'companyCode', id: 'companyCode', autocomplete: '' }),
      looksLikeOtpField({ name: 'otpCode', id: 'otpCode', autocomplete: 'one-time-code' })
    ]`,
    context
  );
  assert.deepEqual(Array.from(result), [false, true]);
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

function loadBackgroundContext() {
  const source = fs.readFileSync(path.join(projectRoot, 'Extension/Resources/background.js'), 'utf8');
  const storage = {};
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
        sendNativeMessage: async () => ({ ok: false }),
        onMessage: { addListener() {} },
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
        sendMessage: async () => ({}),
        get: async () => ({})
      }
    },
    chrome: undefined
  });

  vm.runInContext(source, context, { filename: 'background.js' });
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

test('manifest uses optional per-site access and reports version 0.1.4', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'Extension/Resources/manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.4');
  assert.deepEqual(manifest.optional_host_permissions, ['*://*/*']);
  assert.equal('host_permissions' in manifest, false);
  assert.equal('content_scripts' in manifest, false);
  assert.ok(manifest.permissions.includes('scripting'));
});
