import test from 'node:test';
import assert from 'node:assert/strict';
import { PromptSession } from '../tui/ui.mjs';

function keySource(keys) {
  let index = 0;
  const fn = async () => keys[index++];
  fn.calls = () => index;
  return fn;
}

function fakeOutput() {
  return {
    isTTY: true,
    chunks: [],
    write(text) {
      this.chunks.push(String(text));
      return true;
    },
    text() {
      return this.chunks.join('');
    },
  };
}

test('select: Up/Down and j/k move the highlight, Enter chooses', async () => {
  const output = fakeOutput();
  const session = new PromptSession({ keys: keySource(['down', 'j', 'enter']), output, isTTY: true });
  const choice = await session.select({ title: 'Pick', options: ['one', 'two', 'three'] });
  assert.equal(choice.cancelled, false);
  assert.equal(choice.index, 2);
  assert.equal(choice.value, 'three');
});

test('select: Up wraps around and digits jump to that option', async () => {
  let session = new PromptSession({ keys: keySource(['up', 'enter']), output: fakeOutput(), isTTY: true });
  assert.equal((await session.select({ options: ['a', 'b', 'c'] })).index, 2);
  session = new PromptSession({ keys: keySource(['2', 'enter']), output: fakeOutput(), isTTY: true });
  assert.equal((await session.select({ options: ['a', 'b', 'c'] })).index, 1);
});

test('select: q cancels', async () => {
  const session = new PromptSession({ keys: keySource(['q']), output: fakeOutput(), isTTY: true });
  const choice = await session.select({ options: ['a'] });
  assert.equal(choice.cancelled, true);
  assert.equal(choice.value, null);
});

test('confirm: y/n/Enter(default)/q', async () => {
  const make = (keys, def) =>
    new PromptSession({ keys: keySource(keys), output: fakeOutput(), isTTY: true }).confirm({
      message: 'Go?',
      default: def,
    });
  assert.equal(await make(['y'], true), true);
  assert.equal(await make(['n'], true), false);
  assert.equal(await make(['enter'], true), true);
  assert.equal(await make(['enter'], false), false);
  assert.equal(await make(['q'], true), null);
});

test('password: masks input with *, Backspace edits, value is never echoed', async () => {
  const output = fakeOutput();
  const session = new PromptSession({
    keys: keySource(['a', 'b', 'backspace', 'c', 'enter']),
    output,
    isTTY: true,
  });
  const value = await session.password({ message: 'Key:' });
  assert.equal(value, 'ac');
  const text = output.text();
  assert.equal(text.includes('ab'), false);
  assert.equal(text.includes('ac'), false);
  assert.equal(text.includes('*'), true);
});

test('password: Ctrl+C cancels cleanly', async () => {
  const session = new PromptSession({ keys: keySource(['x', 'ctrl-c']), output: fakeOutput(), isTTY: true });
  assert.equal(await session.password({ message: 'Key:' }), null);
  assert.equal(session.cancelled, true);
});

test('non-TTY never consumes keys and returns defaults', async () => {
  const keys = keySource([]);
  const session = new PromptSession({ keys, output: { isTTY: false, write() {} }, isTTY: false });
  const choice = await session.select({ options: ['a', 'b'] });
  assert.equal(choice.index, 0);
  assert.equal(await session.confirm({ message: 'Go?', default: false }), false);
  assert.equal(await session.password({ message: 'Key:' }), null);
  assert.equal(keys.calls(), 0);
});
