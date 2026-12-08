import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonc, stripJsonComments, stripTrailingCommas } from '../tui/core/jsonc.mjs';

test('stripJsonComments removes line and block comments', () => {
  const text = '{\n  // line\n  "a": 1, /* block */\n  "b": 2\n}\n';
  assert.deepEqual(JSON.parse(stripJsonComments(text)), { a: 1, b: 2 });
});

test('comment markers inside strings are preserved', () => {
  const text = '{"url":"http://127.0.0.1:31416/v1","x":"a/*b*/c","y":"//not a comment"}';
  assert.deepEqual(parseJsonc(text), {
    url: 'http://127.0.0.1:31416/v1',
    x: 'a/*b*/c',
    y: '//not a comment',
  });
});

test('escaped quotes do not end the string early', () => {
  const text = '{"a":"quote \\" // still string","b":2} // tail';
  assert.deepEqual(parseJsonc(text), { a: 'quote " // still string', b: 2 });
});

test('trailing commas are dropped outside strings', () => {
  assert.equal(stripTrailingCommas('{"a":[1,2,],}').includes(',]'), false);
  assert.deepEqual(parseJsonc('{\n "a": [1, 2,],\n}'), { a: [1, 2] });
  assert.deepEqual(parseJsonc('{"a":"x,]" }'), { a: 'x,]' });
});

test('invalid JSONC throws SyntaxError', () => {
  assert.throws(() => parseJsonc('{ nope'), SyntaxError);
});
