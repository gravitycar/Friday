import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { checkGitLabReadPath } from '../src/api/mcp-paths.js';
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
