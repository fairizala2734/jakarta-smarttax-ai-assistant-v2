const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function mount() {
  const state = [];
  let index;
  const effects = [];
  const dialog = { shown: false, showModal() { this.shown = true; }, close() { this.shown = false; } };
  const ref = { current: dialog };
  const hooks = { ...React, useEffect(fn) { effects.push(fn); }, useRef: () => ref,
    useState(value) {
      const i = index++;
      if (!(i in state)) state[i] = typeof value === 'function' ? value() : value;
      return [state[i], v => { state[i] = v; }];
    } };
  const code = ts.transpileModule(fs.readFileSync(require.resolve('../src/components/AccountTrash.tsx'), 'utf8'), {
    fileName: 'AccountTrash.tsx', compilerOptions: { jsx: ts.JsxEmit.React, esModuleInterop: true,
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = {};
  new Function('exports', 'require', code)(mod, () => hooks);
  const calls = [];
  const row = { id: 'id', username: 'demo', previous_account_state: 'disabled', conversation_count: 2,
    trash_cycle_id: 'cycle', trashed_at: 0, trash_purge_after: 2592000000, remaining_ms: 10000 };
  const loadedAt = Date.now();
  return { calls, dialog, flush: () => effects.splice(0).map(fn => fn()), render: (busy = false, remaining_ms = 10000) => {
    index = 0;
    effects.length = 0;
    return mod.default({ items: [{ ...row, remaining_ms }], busy, loadedAt, run: (...args) => calls.push(args) });
  } };
}

function find(node, type) {
  if (Array.isArray(node)) return node.flatMap(n => find(n, type));
  if (!node?.props) return [];
  return [...(node.type === type ? [node.props] : []), ...find(node.props.children, type)];
}

test('Trash renders WIB, count and previous status, disables expired restore and submits cycle', () => {
  const { calls, render } = mount();
  const html = renderToStaticMarkup(render());
  for (const text of ['WIB', 'Nonaktif', '2 percakapan', 'Trash (1)']) assert.ok(html.includes(text));
  assert.equal(find(render(false, 0), 'button')[0].disabled, true);
  assert.ok(find(render(true), 'button').every(b => b.disabled));
  find(render(), 'button')[0].onClick();
  assert.deepEqual(calls[0].slice(0, 2), ['/api/admin/trash/id/restore', { cycle: 'cycle' }]);
});

test('Permanent purge requires username and submits only a single cycle with displayed count', () => {
  const { calls, render } = mount();
  find(render(), 'button')[1].onClick();
  const submit = busy => find(render(busy), 'form')[0].onSubmit({ preventDefault() {} });
  const type = value => find(render(), 'input')[0].onChange({ target: { value } });
  type('other');
  submit(false);
  type('demo');
  submit(true);
  assert.equal(calls.length, 0);
  submit(false);
  assert.deepEqual(calls[0].slice(0, 2), ['/api/admin/trash/id/purge', { cycle: 'cycle', count: 2, username: 'demo' }]);
});

test('countdown disables restore exactly at deadline and dialog effects run', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const { render, dialog, flush } = mount();
  render();
  const [cleanup] = flush();
  t.mock.timers.tick(9999);
  assert.equal(find(render(), 'button')[0].disabled, false);
  t.mock.timers.tick(1);
  assert.equal(find(render(), 'button')[0].disabled, true);
  assert.match(renderToStaticMarkup(render()), /Waktu habis/);
  cleanup();
  find(render(), 'button')[1].onClick();
  render();
  const [stop] = flush();
  assert.equal(dialog.shown, true);
  find(render(), 'button')[2].onClick();
  assert.equal(dialog.shown, false);
  stop();
});
