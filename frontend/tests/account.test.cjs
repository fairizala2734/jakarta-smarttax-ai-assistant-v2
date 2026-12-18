'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadFrontendTs } = require('./quality-fixtures.cjs');

const account = loadFrontendTs('lib/account.ts');
const appearance = loadFrontendTs('lib/appearance.ts');

test('13C / AC01 / AC12: register validation enforces 8-128 Unicode password, username without @, valid email, and step-1 separation', () => {
  // 7 chars rejected, 129 chars rejected
  assert.ok(account.validatePasswordInput('1234567'));
  assert.ok(account.validatePasswordInput('a'.repeat(129)));
  assert.ok(account.validatePasswordInput('🔐'.repeat(7)));

  // 8, 16, 128 chars and 8 Unicode codepoints accepted without truncation
  assert.equal(account.validatePasswordInput('12345678'), null);
  assert.equal(account.validatePasswordInput('1234567890123456'), null);
  assert.equal(account.validatePasswordInput('a'.repeat(128)), null);
  assert.equal(account.validatePasswordInput('🔐'.repeat(8)), null);

  // Step 1 validation does NOT require termsAccepted yet
  const step1Ok = account.validateRegisterStep1({
    name: 'Budi Santoso',
    username: 'budi.santoso',
    email: 'budi@example.local',
    password: 'sandi8ch',
    passwordConfirm: 'sandi8ch',
  });
  assert.deepEqual(step1Ok, {});

  // Step 1 validation rejects invalid username (@), email, and mismatched password confirmation
  const step1Invalid = account.validateRegisterStep1({
    name: 'A',
    username: 'budi@example.local',
    email: 'not-an-email',
    password: 'sandi8ch',
    passwordConfirm: 'berbeda8',
  });
  assert.ok(step1Invalid.name);
  assert.ok(step1Invalid.username);
  assert.ok(step1Invalid.email);
  assert.ok(step1Invalid.passwordConfirm);
});

test('13C / AC02 / AC09: AuthProvider and LocalAuthForm contain zero Google OAuth references and zero ST monogram/tabs', () => {
  const authProviderSrc = fs.readFileSync(
    path.join(__dirname, '../src/components/AuthProvider.tsx'),
    'utf8',
  );
  const localFormSrc = fs.readFileSync(
    path.join(__dirname, '../src/components/LocalAuthForm.tsx'),
    'utf8',
  );
  assert.ok(!/google/i.test(authProviderSrc), 'AuthProvider must not contain Google OAuth references');
  assert.ok(!/google/i.test(localFormSrc), 'LocalAuthForm must not contain Google OAuth references');
  assert.ok(localFormSrc.includes('Jakarta SmartTax AI'));
  assert.ok(!localFormSrc.includes('auth-monogram'), 'Login/Register must not show ST monogram');
  assert.ok(!localFormSrc.includes('role="tablist"'), 'Login/Register must not show auth tabs');
  assert.ok(localFormSrc.includes('Lanjut ke ketentuan'));
});

test('13C / AC05: TermsPrivacy & PrivacyChoices reflect v1.1 pilot status without 3 old contribution radios', () => {
  const termsSrc = fs.readFileSync(
    path.join(__dirname, '../src/components/TermsPrivacy.tsx'),
    'utf8',
  );
  const privacySrc = fs.readFileSync(
    path.join(__dirname, '../src/components/PrivacyChoices.tsx'),
    'utf8',
  );
  assert.equal(account.CURRENT_POLICY_VERSION, '1.1');
  assert.ok(termsSrc.includes('Apa yang terjadi saat saya mendaftar?'));
  assert.ok(termsSrc.includes('Siapa yang dapat melihat percakapan saya?'));
  assert.ok(termsSrc.includes('Bagaimana saya menghubungi pengelola?'));
  assert.ok(termsSrc.includes('Setuju dan buat akun'));
  assert.ok(termsSrc.includes('if (!accepted || busy || !onConfirmAccept) return;'), 'TermsPrivacy must block submit until explicitly accepted');
  assert.ok(termsSrc.includes('disabled={!accepted || busy}'), 'TermsPrivacy submit button must stay disabled until checkbox is checked');
  assert.ok(!privacySrc.includes('role="radiogroup"'), 'Settings Privasi & Data must not show 3 old radio options');
  assert.ok(privacySrc.includes('Baca Ketentuan &amp; Kebijakan Privasi'));
  assert.ok(privacySrc.includes('rel="noopener noreferrer"'));
});

test('13D / AC10: unified appearance helper manages visitor theme independently of logged-in account preferences', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };

  assert.equal(appearance.readVisitorTheme(mockStorage), null);
  assert.equal(appearance.resolveEffectiveTheme('system', true), 'dark');
  assert.equal(appearance.resolveEffectiveTheme('system', false), 'light');
  assert.equal(appearance.saveVisitorTheme('light', mockStorage), true);
  assert.equal(appearance.readVisitorTheme(mockStorage), 'light');
  assert.equal(appearance.saveVisitorTheme('dark', mockStorage), true);
  assert.equal(appearance.readVisitorTheme(mockStorage), 'dark');

  // Logged-in user preferences stay isolated from visitor theme and across account switches
  assert.equal(appearance.resolveEffectiveTheme('light', true), 'light');
  assert.equal(appearance.resolveEffectiveTheme('dark', false), 'dark');
  assert.equal(appearance.resolveEffectiveTheme('system', false), 'light');
  // Visitor preference remains intact for post-logout fallback
  assert.equal(appearance.readVisitorTheme(mockStorage), 'dark');
});

test('13D / AC06: transitional local feedback stores per-account vote without copying chat text and supports undo', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };

  const saved = account.saveLocalFeedbackReaction(
    'user-a',
    {
      message_id: 'msg-1',
      vote: 'down',
      reason: 'Sumber atau pasal kurang jelas',
      comment: 'Mohon sebutkan nomor pasal.',
    },
    mockStorage,
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.record.storage_scope, 'device_local_only');
  assert.deepEqual(account.loadLocalFeedbackMap('user-b', mockStorage), {});
  assert.equal(account.loadLocalFeedbackMap('user-a', mockStorage)['msg-1'].vote, 'down');

  account.removeLocalFeedbackReaction('user-a', 'msg-1', mockStorage);
  assert.deepEqual(account.loadLocalFeedbackMap('user-a', mockStorage), {});
});
