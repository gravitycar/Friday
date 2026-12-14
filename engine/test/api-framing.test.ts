import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeMessage, LineDecoder, MessageTooLargeError, TruncatedMessageError } from '../src/api/framing.js';

describe('framing', () => {
  it('splits two messages in one chunk', () => {
    assert.deepEqual(new LineDecoder().push(Buffer.from('a\nb\n')), ['a', 'b']);
  });

  it('joins a message split across chunks', () => {
    const d = new LineDecoder();
    assert.deepEqual(d.push(Buffer.from('{"x"')), []);
    assert.deepEqual(d.push(Buffer.from(':1}\n')), ['{"x":1}']);
  });

  it('decodes a multibyte character split between chunks', () => {
    const bytes = Buffer.from('café\n');
    const d = new LineDecoder();
    assert.deepEqual(d.push(bytes.subarray(0, 4)), []);
    assert.deepEqual(d.push(bytes.subarray(4)), ['café']);
  });

  it('refuses a line over the limit before any newline arrives', () => {
    assert.throws(() => new LineDecoder(1024).push(Buffer.alloc(2048, 0x61)), MessageTooLargeError);
  });

  it('refuses a complete line over the limit', () => {
    assert.throws(() => new LineDecoder(8).push(Buffer.from('aaaaaaaaaaaa\n')), MessageTooLargeError);
  });

  it('reports bytes left at the end of the stream', () => {
    const d = new LineDecoder();
    d.push(Buffer.from('abc'));
    assert.throws(() => d.end(), TruncatedMessageError);
  });

  it('accepts an empty stream at the end', () => {
    assert.doesNotThrow(() => new LineDecoder().end());
  });

  it('encodes one object per line', () => {
    assert.equal(encodeMessage({ a: 1 }), '{"a":1}\n');
  });

  it('refuses to encode a message over 4 MiB', () => {
    assert.throws(() => encodeMessage({ text: 'x'.repeat(4 * 1024 * 1024) }), MessageTooLargeError);
  });
});
