const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const postcss = require('postcss');

const sheets = ['globals', 'auth', 'dashboard'].map(name => {
  const file = path.join(__dirname, '../src/app', name + '.css');
  return postcss.parse(fs.readFileSync(file, 'utf8'), { from: file });
});

function declarations(selector) {
  const result = {};
  for (const sheet of sheets) sheet.walkRules(rule => {
    if (rule.selectors.includes(selector)) rule.walkDecls(d => { result[d.prop] = d.value; });
  });
  return result;
}

function luminance(hex) {
  assert.match(hex, /^#[a-f0-9]{6}$/i);
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const palette = {
  dark: ['#0b1220', '#e2e8f0', '#3b82f6', '#60a5fa', '#93c5fd', '#22d3ee', '#ffffff12', '#ffffff1a'],
  light: ['#f1f5f9', '#1e293b', '#1e3a8a', '#3b82f6', '#60a5fa', '#008ed3', '#0f172a14', '#0f172a1f'],
};
for (const [mode, expected] of Object.entries(palette)) {
  const attrs = [mode === 'dark' ? ':root' : 'html[data-theme="light"]',
    '.app-layout[data-chat-theme="' + mode + '"]', '.jst-workspace[data-jst-theme="' + mode + '"]'];
  test(mode + ' uses the Jakarta SmartTax palette across all theme scopes', () => {
    for (const selector of attrs) {
      const vars = declarations(selector);
      assert.deepEqual(['bg-main', 'text-primary', 'brand-primary', 'brand-secondary',
        'brand-accent', 'brand-cyan', 'border-subtle', 'border-hover'].map(k => vars['--' + k]), expected);
    }
  });

  test(mode + ' text, focus, control edges and primary states meet contrast targets', () => {
    const vars = { ...declarations(':root'), ...declarations(attrs[0]), ...declarations('.jst-workspace') };
    function resolve(name) {
      const value = vars['--' + name];
      const alias = /^var\(--([\w-]+)\)$/.exec(value);
      return alias ? resolve(alias[1]) : value;
    }
    function check(fg, bg, min = 4.5) {
      const a = luminance(resolve(fg)), b = luminance(resolve(bg));
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= min, fg + ' on ' + bg + ' contrast ' + ratio.toFixed(2));
    }
    for (const surface of ['bg-main', 'bg-sidebar', 'bg-surface', 'bg-raised', 'bg-surface-hover', 'selected-bg']) {
      for (const text of ['text-primary', 'text-secondary', 'text-muted', 'chat-accent']) check(text, surface);
      check('focus-ring', surface, 3);
    }
    for (const surface of ['bg-main', 'bg-surface', 'bg-raised', 'bg-focus']) check('control-line', surface, 3);
    for (const state of ['brand-primary', 'primary-hover', 'primary-pressed', 'auth-accent', 'auth-accent-hover'])
      check('on-primary', state);
    check('auth-link', 'auth-surface');
    check('jst-accent', 'jst-panel');
    check('text-muted', 'bg-disabled');
  });
}

test('primary controls and account dialogs use shared colors', () => {
  for (const selector of ['.send-btn.ready', '.chat-resend', '.jst-float-btn.primary',
    '.jst-eval-btn.primary', '.q-btn.primary', '.jst-button-primary', '.rename-chat-actions .rename-chat-save']) {
    const rule = declarations(selector);
    assert.equal(rule.background, 'var(--brand-primary)', selector);
    assert.equal(rule.color, 'var(--on-primary)', selector);
  }
  assert.equal(declarations('.auth-primary-btn').background, 'var(--auth-accent)');
  assert.equal(declarations('.composer-shell:focus-within')['border-color'], 'var(--focus-ring)');
  assert.equal(declarations('.q-btn.primary:hover:not(:disabled)').background, 'var(--primary-hover)');
  assert.equal(declarations('.auth-primary-btn:active:not(:disabled)').background, 'var(--primary-pressed)');
  assert.equal(declarations('.q-btn:disabled').background, 'var(--bg-disabled)');
  assert.equal(declarations('.q-btn.danger').color, 'var(--danger-text)');
});
