import { MAX_MESSAGE_BYTES } from './contract.js';

export class MessageTooLargeError extends Error {}
export class TruncatedMessageError extends Error {}

export function encodeMessage(msg: object): string {
  const text = JSON.stringify(msg) + '\n';
  const size = Buffer.byteLength(text);
  if (size > MAX_MESSAGE_BYTES) {
    throw new MessageTooLargeError(`Message is ${size} bytes, over the ${MAX_MESSAGE_BYTES} byte limit`);
  }
  return text;
}

export class LineDecoder {
  private pending = Buffer.alloc(0);

  constructor(private readonly maxBytes: number = MAX_MESSAGE_BYTES) {}

  push(chunk: Buffer): string[] {
    this.pending = Buffer.concat([this.pending, chunk]);
    const lines: string[] = [];
    let start = 0;
    for (let i = this.pending.indexOf(0x0a, start); i !== -1; i = this.pending.indexOf(0x0a, start)) {
      if (i - start > this.maxBytes) throw this.tooLarge();
      lines.push(this.pending.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
    this.pending = this.pending.subarray(start);
    if (this.pending.length > this.maxBytes) throw this.tooLarge();
    return lines;
  }

  end(): void {
    if (this.pending.length > 0) {
      throw new TruncatedMessageError(`Connection ended with ${this.pending.length} bytes and no newline`);
    }
  }

  private tooLarge(): MessageTooLargeError {
    return new MessageTooLargeError(`A message exceeded the ${this.maxBytes} byte limit`);
  }
}
