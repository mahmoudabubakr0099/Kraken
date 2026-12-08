import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderText,
  renderJsonTemplate,
  RenderError,
  findUnresolvedTokens,
  assertFullyRendered,
} from '../tui/core/render.mjs';

test('renderText substitutes known tokens verbatim', () => {
  const out = renderText('home={{HOME}} node={{NODE_EXE}}', {
    HOME: 'C:\\Users\\someone',
    NODE_EXE: 'node',
  });
  assert.equal(out, 'home=C:\\Users\\someone node=node');
});

test('renderJsonTemplate escapes values for JSON string context', () => {
  const home = 'C:\\Users\\a"b\\c';
  const out = renderJsonTemplate('{"path":"{{HOME}}","n":1}', { HOME: home });
  assert.deepEqual(JSON.parse(out), { path: home, n: 1 });
});

test('renderJsonTemplate keeps placeholders outside strings untouched', () => {
  const out = renderJsonTemplate('{"a":"{{CHANNEL_ID}}"}', { CHANNEL_ID: '-100' });
  assert.equal(out, '{"a":"-100"}');
});

test('unknown token throws RenderError naming the token', () => {
  assert.throws(
    () => renderText('{{NOPE}}', {}),
    (err) => err instanceof RenderError && err.token === 'NOPE' && /NOPE/.test(err.message),
  );
});

test('unresolved secret throws (fail closed)', () => {
  assert.throws(
    () => renderText('{{SECRET:deepai}}', { secrets: {} }),
    (err) => err instanceof RenderError && err.token === 'SECRET:deepai',
  );
});

test('resolved secret renders in both contexts', () => {
  const vars = { secrets: { deepai: 'abc"def\\ghi' } };
  assert.equal(renderText('{{SECRET:deepai}}', vars), 'abc"def\\ghi');
  const json = renderJsonTemplate('{"apiKey":"{{SECRET:deepai}}"}', vars);
  assert.equal(JSON.parse(json).apiKey, 'abc"def\\ghi');
});

test('findUnresolvedTokens and assertFullyRendered', () => {
  assert.deepEqual(findUnresolvedTokens('a {{HOME}} b {{SECRET:x}}'), ['{{HOME}}', '{{SECRET:x}}']);
  assert.deepEqual(findUnresolvedTokens('clean'), []);
  assert.equal(assertFullyRendered('clean'), true);
  assert.throws(() => assertFullyRendered('left {{TOKEN}}'), RenderError);
});
