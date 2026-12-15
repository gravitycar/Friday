import fs from 'node:fs/promises';

export const HEADER_READ_BYTES = 64 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;

export interface BundleHeader {
  version: 2 | 3;
  prerequisites: string[];
  refs: { sha: string; name: string }[];
}

export class BundleFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundleFormatError';
  }
}

function hasControlOrSpace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export async function readBundleHeader(file: string): Promise<BundleHeader> {
  const handle = await fs.open(file, 'r');
  let text: string;
  try {
    const buf = Buffer.alloc(HEADER_READ_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEADER_READ_BYTES, 0);
    text = buf.subarray(0, bytesRead).toString('latin1');
  } finally {
    await handle.close();
  }
  const lines = text.split('\n');
  const first = lines[0];
  let version: 2 | 3;
  if (first === '# v2 git bundle') version = 2;
  else if (first === '# v3 git bundle') version = 3;
  else throw new BundleFormatError('line 1 is not a git bundle signature');

  const header: BundleHeader = { version, prerequisites: [], refs: [] };
  let i = 1;
  if (version === 3) {
    for (; i < lines.length; i++) {
      const line = lines[i] as string;
      if (!line.startsWith('@')) break;
      if (line !== '@object-format=sha1') {
        throw new BundleFormatError(`line ${i + 1} has an unsupported capability "${line.slice(0, 60)}"`);
      }
    }
  }
  for (; i < lines.length; i++) {
    const line = lines[i] as string;
    if (i === lines.length - 1) {
      throw new BundleFormatError(`the header does not end within ${HEADER_READ_BYTES} bytes`);
    }
    if (line === '') return header;
    if (line.startsWith('-')) {
      const sha = line.slice(1, 41);
      const rest = line.slice(41);
      if (!SHA_RE.test(sha) || (rest !== '' && !rest.startsWith(' '))) {
        throw new BundleFormatError(`line ${i + 1} is not a prerequisite line`);
      }
      header.prerequisites.push(sha);
      continue;
    }
    const sha = line.slice(0, 40);
    const name = line.slice(41);
    if (!SHA_RE.test(sha) || line[40] !== ' ' || name === '' || hasControlOrSpace(name)) {
      throw new BundleFormatError(`line ${i + 1} is not a ref line`);
    }
    header.refs.push({ sha, name });
  }
  throw new BundleFormatError('the header has no end');
}
