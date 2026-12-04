const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ts=require('typescript');
const code=ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/lib/mathPresentation.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
const scope={exports:{},require};vm.runInNewContext(code,scope);
const {mathToken,inlinePresentationParts,prepareMathLines,renderMathMarkup}=scope.exports;

test('exact leaked tax formulas render numbers, units and multiplication without raw visible TeX',()=>{
  const raw=String.raw`$\text{Rp530.873.840} / \text{240 m}^2 = \text{Rp2.211.974,33/m}^2$`;
  const token=mathToken(raw);
  assert.equal(token.source,raw.slice(1,-1));
  const html=renderMathMarkup(token);
  assert.ok(html.includes('class="katex"'));
  assert.ok(html.includes('Rp530.873.840'));
  assert.ok(html.includes('Rp2.211.974,33/m'));
  assert.ok(html.includes('<math'));
  assert.ok(renderMathMarkup(mathToken(String.raw`$(\text{Rp1.975.321} \times 80) + (\text{Rp2.486.753} \times 80)$`)).includes('×'));
});

test('fractions, nested text and all four delimiter styles remain renderable',()=>{
  for(const raw of [String.raw`$\frac{1+2}{3}$`,String.raw`$$\frac{\text{Jumlah nilai}}{\text{Jumlah data}}$$`,String.raw`\(80\times 3=240\)`,String.raw`\[m^2\]`]){
    assert.ok(renderMathMarkup(mathToken(raw)),raw);
  }
});

test('citations, Markdown emphasis, inline code and dollar prices are preserved',()=>{
  const raw=String.raw`**Hasil** $\text{Rp511.432}$ [1, 2] dan kode \`x\` biaya $100 dan $200.`.replace(/\\`/g,'`');
  const parts=inlinePresentationParts(raw);
  assert.equal(parts.join(''),raw);
  assert.ok(parts.includes('[1, 2]'));
  assert.equal(mathToken('$100 dan $'),null);
  assert.equal(mathToken('`$x^2$`'),null);
  assert.equal(inlinePresentationParts('`$x^2$`')[1],'`$x^2$`');
});

test('multiline display equations join without altering code or other paragraphs',()=>{
  const raw='Sebelum\n$$\n\\frac{1}{3}\n$$\nSesudah\n```tex\n$$\nx\n$$\n```';
  const shown=prepareMathLines(raw);
  assert.ok(shown.includes('$$ \\frac{1}{3} $$'));
  assert.ok(shown.includes('```tex\n$$\nx\n$$\n```'));
  assert.ok(shown.startsWith('Sebelum\n'));
});

test('broken and partial streamed formulas cannot crash, macros cannot leak across expressions',()=>{
  assert.equal(mathToken('$\\frac{1}{'),null);
  assert.equal(renderMathMarkup({source:'\\frac{1}{',display:false}),null);
  renderMathMarkup({source:'\\gdef\\saved{123}\\saved',display:false});
  assert.equal(renderMathMarkup({source:'\\saved',display:false}),null);
});

test('untrusted model TeX cannot insert executable HTML or external images',()=>{
  for(const source of [String.raw`\href{javascript:alert(1)}{click}`,String.raw`\includegraphics{https://example.test/a.png}`,String.raw`\text{<img src=x onerror=alert(1)>}`]){
    const html=renderMathMarkup({source,display:false});
    if(html){assert.ok(!/<(?:script|img)\b/i.test(html));assert.ok(!/href="javascript:/i.test(html));}
  }
});
