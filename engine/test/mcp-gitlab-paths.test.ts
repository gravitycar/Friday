import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { checkGitLabReadPath } from '../src/api/mcp-paths.js';
import { FakeGitLab } from './support/fake-gitlab.js';
import { refusal } from './support/api.js';
import { testMcp } from './support/mcp.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const P = 'projects/metarouter%2Fion';

const ALLOWED = [
  P,
  `${P}?statistics=false`,
  'projects/123',
  `${P}/merge_requests`,
  `${P}/merge_requests?state=opened&author_id=7`,
  `${P}/merge_requests/4657`,
  `${P}/merge_requests/4657/discussions`,
  `${P}/merge_requests/4657/discussions/d1`,
  `${P}/merge_requests/4657/notes/11`,
  `${P}/merge_requests/4657/notes/11/award_emoji`,
  `${P}/merge_requests/4657/changes`,
  `${P}/merge_requests/4657/diffs`,
  `${P}/merge_requests/4657/commits`,
  `${P}/merge_requests/4657/pipelines`,
  `${P}/merge_requests/4657/award_emoji`,
  `${P}/pipelines/500`,
  `${P}/pipelines/500/jobs`,
  `${P}/jobs/88`,
  `${P}/jobs/88/trace`,
  `${P}/commits/abc123`,
  `${P}/commits/abc123/diff`,
  `${P}/repository/files/src%2Fmain.ts/raw?ref=master`,
  `${P}/repository/files/hooks%2Fpre-commit`,
  `${P}/repository/tree?path=src`,
  `${P}/repository/compare?from=a&to=b`,
  `${P}/repository/commits`,
  `${P}/repository/merge_base?refs[]=a&refs[]=b`,
];

const DENIED = [
  `${P}/variables`,
  `${P}/variables/TOKEN`,
  'groups/metarouter/variables',
  'groups/123',
  `${P}/access_tokens`,
  `${P}/deploy_tokens`,
  `${P}/deploy_keys`,
  `${P}/hooks`,
  `${P}/runners`,
  'runners/all',
  'users/5/impersonation_tokens',
  'users/5',
  'user',
  'admin/ci/variables',
  'projects',
  'projects/',
  `${P}/secure_files`,
  `${P}/jobs/88/artifacts`,
  `${P}/jobs`,
  `${P}/merge_requests/4657/approvals`,
  `${P}/merge_requests/abc`,
  `${P}/VARIABLES`,
  `${P}/repository/archive`,
  `${P}/members`,
  'version',
];

const DENIED_VARIANTS = [
  `${P}/VARIABLES`,
  `${P}/Variables/TOKEN`,
  `${P}/%76ariables`,
  `${P}/%76ARIABLES/TOKEN`,
  `${P}/variables/`,
  `${P}/variables?per_page=100`,
  `${P}/hooks/`,
  `${P}/%48ooks?x=1`,
  `${P}/access_tokens/`,
  `${P}/merge_requests/4657/../variables`,
  'PROJECTS/x/variables',
  'Projects/x/hooks',
];

const FILE_NAMES_ALLOWED = [
  `${P}/repository/files/variables`,
  `${P}/repository/files/variables/raw?ref=master`,
  `${P}/repository/files/hooks/x`,
  `${P}/repository/files/hooks%2Fx/raw`,
  `${P}/repository/files/users`,
];

describe('gitlab_read path check', () => {
  it('refuses encoded, case, trailing-slash and query-string variants of refused names', () => {
    for (const p of DENIED_VARIANTS) assert.notEqual(checkGitLabReadPath(p), null, p);
  });

  it('still allows a repository file whose name is a refused word', () => {
    for (const p of FILE_NAMES_ALLOWED) assert.equal(checkGitLabReadPath(p), null, p);
  });

  it('accepts every read shape the jobs use', () => {
    for (const p of ALLOWED) assert.equal(checkGitLabReadPath(p), null, p);
  });

  it('refuses secret-bearing and unrelated paths', () => {
    for (const p of DENIED) assert.notEqual(checkGitLabReadPath(p), null, p);
  });

  it('refuses a project variables read before it reaches GitLab', async () => {
    const rig = await testMcp();
    try {
      const { token } = rig.boundRun();
      const err = await refusal(rig.engine(token).call('mcp.gitlabRead', { path: 'projects/x/variables' }));
      assert.equal(err.code, 'not_allowed');
      assert.equal(err.field, 'path');
      assert.equal(rig.fakeGitLab.calls.length, 0);
      const ok = await rig.engine(token).call('mcp.gitlabRead', { path: `${P}/merge_requests/4657` });
      assert.equal(ok.truncated, false);
      assert.equal(rig.fakeGitLab.calls.length, 1);
    } finally {
      await rig.close();
    }
  });
});

describe('gitlab_read token fields', () => {
  const project = {
    id: 1,
    name: 'ion',
    runners_token: 'x',
    nested: { deep: { build_token: 'y', keep: 1 } },
    list: [{ a: 1, ci_job_token: 'z' }, { b: [{ trigger_token: 't', ok: true }] }],
  };

  async function readData(body: unknown): Promise<unknown> {
    const rig = await testMcp({ gitlabRoutes: [[`GET ^${P}$`, () => body]] });
    try {
      const { token } = rig.boundRun();
      return (await rig.engine(token).call('mcp.gitlabRead', { path: P })).data;
    } finally {
      await rig.close();
    }
  }

  it('removes runners_token and other _token keys at any depth', async () => {
    assert.deepEqual(await readData(project), {
      id: 1,
      name: 'ion',
      nested: { deep: { keep: 1 } },
      list: [{ a: 1 }, { b: [{ ok: true }] }],
    });
  });

  it('removes _token keys from each object of an array answer', async () => {
    assert.deepEqual(
      await readData([
        { id: 1, runners_token: 'a' },
        { id: 2, token_name: 'kept' },
      ]),
      [{ id: 1 }, { id: 2, token_name: 'kept' }],
    );
  });

  it('leaves an answer without token keys unchanged', async () => {
    const plain = { id: 1, title: 'x', labels: ['a'], nested: { n: null, m: [1, 2] } };
    assert.deepEqual(await readData(plain), plain);
  });

  it('matches the _token suffix in any letter case', async () => {
    assert.deepEqual(
      await readData({ id: 1, Private_Token: 'a', RUNNERS_TOKEN: 'b', Deep: [{ Job_TOKEN: 'c', ok: 1 }] }),
      {
        id: 1,
        Deep: [{ ok: 1 }],
      },
    );
  });

  it('keeps keys that only contain token without the suffix', async () => {
    const body = { token_name: 'ci', tokens: [1, 2], tokens_count: 3, token: 'bare', token_expires_at: null };
    assert.deepEqual(await readData(body), {
      token_name: 'ci',
      tokens: [1, 2],
      tokens_count: 3,
      token: 'bare',
      token_expires_at: null,
    });
  });

  it('removes token fields from every page of an all-pages read', async () => {
    const pages: Record<string, unknown[]> = {
      '1': [{ id: 1, runners_token: 'a' }],
      '2': [{ id: 2, nested: { access_token: 'b', n: 2 } }],
      '3': [{ id: 3, Private_Token: 'c' }],
    };
    const rig = await testMcp({
      gitlabRoutes: [
        [
          `GET ^${P}/merge_requests$`,
          (req) => {
            const page = req.query.find(([k]) => k === 'page')?.[1] ?? '1';
            const next = String(Number(page) + 1);
            return FakeGitLab.reply(200, pages[page], next in pages ? { 'x-next-page': next } : {});
          },
        ],
      ],
    });
    try {
      const { token } = rig.boundRun();
      const res = await rig.engine(token).call('mcp.gitlabRead', { path: `${P}/merge_requests`, all_pages: true });
      assert.deepEqual(res.data, [{ id: 1 }, { id: 2, nested: { n: 2 } }, { id: 3 }]);
    } finally {
      await rig.close();
    }
  });

  it('removes token fields before the size check', async () => {
    const big = 'x'.repeat(1_200_000);
    const body = { id: 1, runners_token: big, title: 'small' };
    assert.deepEqual(await readData(body), { id: 1, title: 'small' });
  });

  it('leaves a text answer unchanged', async () => {
    const trace = 'runners_token=abc\nprivate_token: def\n';
    const rig = await testMcp({ gitlabRoutes: [['GET /jobs/88/trace$', () => trace]] });
    try {
      const { token } = rig.boundRun();
      const res = await rig.engine(token).call('mcp.gitlabRead', { path: `${P}/jobs/88/trace`, as_text: true });
      assert.equal(res.data, trace);
    } finally {
      await rig.close();
    }
  });
});

describe('gitlab_read as_text and format', () => {
  const TRACE = `${P}/jobs/88/trace`;
  const RAW = `${P}/repository/files/notes.txt/raw`;

  async function withRoutes(
    routes: [string, () => unknown][],
    fn: (call: (params: Record<string, unknown>) => Promise<{ data: unknown; truncated: boolean }>) => Promise<void>,
  ): Promise<void> {
    const rig = await testMcp({ gitlabRoutes: routes });
    try {
      const { token } = rig.boundRun();
      await fn((params) => rig.engine(token).call('mcp.gitlabRead', params as never));
      return;
    } finally {
      await rig.close();
    }
  }

  const AS_TEXT_REFUSED: [string, string][] = [
    ['project details', P],
    ['merge request', `${P}/merge_requests/4657`],
    ['merge request notes', `${P}/merge_requests/4657/notes`],
    ['job details', `${P}/jobs/88`],
    ['raw diffs', `${P}/merge_requests/4657/raw_diffs`],
    ['upper-case path', `${P.toUpperCase()}`],
  ];

  for (const [name, path] of AS_TEXT_REFUSED) {
    it(`refuses as_text on ${name} without reaching GitLab`, async () => {
      const rig = await testMcp();
      try {
        const { token } = rig.boundRun();
        const err = await refusal(rig.engine(token).call('mcp.gitlabRead', { path, as_text: true }));
        assert.equal(err.code, 'not_allowed');
        assert.equal(rig.fakeGitLab.calls.length, 0);
        if (name !== 'upper-case path') assert.equal(err.field, 'as_text');
      } finally {
        await rig.close();
      }
    });
  }

  const FORMAT_REFUSED: [string, Record<string, unknown>][] = [
    ['query key format', { path: P, query: { format: 'json' } }],
    ['query key Format', { path: P, query: { Format: 'json' } }],
    ['query key FORMAT', { path: P, query: { FORMAT: 'json' } }],
    ['path query format', { path: `${P}?format=json` }],
    ['path query FORMAT', { path: `${P}?FORMAT=json` }],
    ['path query encoded key', { path: `${P}?%66ormat=json` }],
    ['path query format on a trace', { path: `${TRACE}?format=json`, as_text: true }],
    ['path query format after other keys', { path: `${P}?a=1&Format=json` }],
  ];

  for (const [name, params] of FORMAT_REFUSED) {
    it(`refuses ${name} without reaching GitLab`, async () => {
      const rig = await testMcp();
      try {
        const { token } = rig.boundRun();
        const err = await refusal(rig.engine(token).call('mcp.gitlabRead', params as never));
        assert.equal(err.code, 'not_allowed');
        assert.equal(err.field, 'query');
        assert.equal(rig.fakeGitLab.calls.length, 0);
      } finally {
        await rig.close();
      }
    });
  }

  it('strips token fields from a JSON-looking body of an allowed text endpoint', async () => {
    const body = JSON.stringify({ id: 1, runners_token: 'x', nested: [{ a_token: 'y', ok: 1 }] });
    await withRoutes([[`GET ^${TRACE}$`, () => ({ status: 200, text: body })]], async (call) => {
      const res = await call({ path: TRACE, as_text: true });
      assert.deepEqual(JSON.parse(res.data as string), { id: 1, nested: [{ ok: 1 }] });
    });
  });

  it('still returns a job trace and a raw file as text', async () => {
    await withRoutes(
      [
        [`GET ^${TRACE}$`, () => ({ status: 200, text: 'line one\nline { two }\n' })],
        [`GET ^${RAW}$`, () => ({ status: 200, text: 'hello [world]\n' })],
      ],
      async (call) => {
        assert.equal((await call({ path: TRACE, as_text: true })).data, 'line one\nline { two }\n');
        assert.equal((await call({ path: RAW, as_text: true })).data, 'hello [world]\n');
      },
    );
  });
});
