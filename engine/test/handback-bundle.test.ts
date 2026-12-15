import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { BundleFormatError, HEADER_READ_BYTES, readBundleHeader } from '../src/handback/bundle.js';
import { makeBundle, makeWorkClone } from './support/bundles.js';
import { makeRemote } from './support/git-fixtures.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

function write(text: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hdr-'));
  const file = path.join(dir, 'x.bundle');
  fs.writeFileSync(file, text);
  return file;
}

async function refusal(file: string): Promise<string> {
  try {
    await readBundleHeader(file);
  } catch (err) {
    assert.ok(err instanceof BundleFormatError, String(err));
    return err.message;
  }
  assert.fail('expected the bundle to be refused');
}

describe('readBundleHeader', () => {
  it('reads the refs and prerequisites of a real bundle', async () => {
    tempRoot();
    const remote = await makeRemote();
    await remote.commit({ 'a.txt': 'a\n' });
    const base = await remote.commit({ 'b.txt': 'b\n' }, { branch: 'feat' });
    const work = await makeWorkClone(remote, 'feat');
    const tip = await work.commit({ 'c.txt': 'c\n' });
    const { file } = await makeBundle(work, 'feat', 'master');
    const header = await readBundleHeader(file);
    assert.deepEqual(header.refs, [{ sha: tip, name: 'refs/heads/feat' }]);
    assert.ok(header.prerequisites.includes(base));
    assert.ok(header.version === 2 || header.version === 3);
  });

  it('accepts a v3 header with the sha1 object format', async () => {
    const file = write(`# v3 git bundle\n@object-format=sha1\n-${SHA} note\n${SHA2} refs/heads/feat\n\nPACK`);
    assert.deepEqual(await readBundleHeader(file), {
      version: 3,
      prerequisites: [SHA],
      refs: [{ sha: SHA2, name: 'refs/heads/feat' }],
    });
  });

  it('accepts a v2 header with no prerequisites', async () => {
    const header = await readBundleHeader(write(`# v2 git bundle\n${SHA} refs/heads/feat\n\nPACK`));
    assert.deepEqual(header.prerequisites, []);
  });

  const bad: [string, string | Buffer, RegExp][] = [
    ['a filter capability', `# v3 git bundle\n@filter=blob:none\n${SHA} refs/heads/f\n\n`, /unsupported capability/],
    [
      'a sha256 object format',
      `# v3 git bundle\n@object-format=sha256\n${SHA} refs/heads/f\n\n`,
      /unsupported capability/,
    ],
    ['a bad signature', `# v1 git bundle\n${SHA} refs/heads/f\n\n`, /signature/],
    ['random bytes', randomBytes(300), /signature/],
    ['an empty file', '', /signature/],
    ['a short ref sha', `# v2 git bundle\nabc refs/heads/f\n\n`, /not a ref line/],
    ['an uppercase ref sha', `# v2 git bundle\n${'A'.repeat(40)} refs/heads/f\n\n`, /not a ref line/],
    ['a ref name with a space', `# v2 git bundle\n${SHA} refs/heads/f g\n\n`, /not a ref line/],
    ['a ref name with a control character', `# v2 git bundle\n${SHA} refs/heads/f\x01\n\n`, /not a ref line/],
    ['a ref with no name', `# v2 git bundle\n${SHA} \n\n`, /not a ref line/],
    ['a bad prerequisite sha', `# v2 git bundle\n-xyz\n${SHA} refs/heads/f\n\n`, /not a prerequisite line/],
    ['a prerequisite with glued text', `# v2 git bundle\n-${SHA}x\n${SHA} refs/heads/f\n\n`, /not a prerequisite line/],
    ['a header that never ends', `# v2 git bundle\n${SHA} refs/heads/f\n`, /does not end/],
  ];
  for (const [name, content, pattern] of bad) {
    it(`refuses ${name}`, async () => {
      assert.match(await refusal(write(content)), pattern);
    });
  }

  it('refuses a header with no end inside the read window', async () => {
    const line = `${SHA} refs/heads/f\n`;
    const text = '# v2 git bundle\n' + line.repeat(Math.ceil((70 * 1024) / line.length));
    assert.ok(text.length > HEADER_READ_BYTES);
    assert.match(await refusal(write(text)), /does not end/);
  });

  it('names the line of the first bad line', async () => {
    assert.match(await refusal(write(`# v2 git bundle\n${SHA} refs/heads/f\nbogus\n\n`)), /line 3/);
  });
});
