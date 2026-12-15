import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BartlebyResumeOpenError,
  BartlebyRunnerError,
  BartlebyUnreachableError,
  BranchMovedError,
  RunFilesMismatchError,
} from '../src/bartleby/errors.js';
import { CommandFailedError } from '../src/exec.js';
import {
  GitLabHttpError,
  GitLabNetworkError,
  GitLabNotFoundError,
  GitLabRateLimitedError,
} from '../src/gitlab/errors.js';
import { UnknownRepoError } from '../src/jobs/errors.js';
import { classifyStartError, type StartErrorKind } from '../src/queue/start-errors.js';
import {
  AgentEnvError,
  HostNotAllowedError,
  JobSnapshotError,
  JobVersionUnavailableError,
  TaskPromptValuesError,
} from '../src/runs/errors.js';
import { TokenMissingError } from '../src/credentials/tokens.js';
import {
  CloneMismatchError,
  FolderInUseError,
  MrHeadMovedError,
  UnsafeWorkPathError,
  WorktreeDirtyError,
} from '../src/workspace/errors.js';

const result = {
  code: 128,
  signal: null,
  stdout: '',
  stderr: 'boom',
  timedOut: false,
  aborted: false,
  overflowed: false,
};

const table: [string, () => unknown, StartErrorKind][] = [
  ['MrHeadMovedError', () => new MrHeadMovedError('a', 'b'), 'head-moved'],
  ['CommandFailedError', () => new CommandFailedError('git', ['fetch'], result), 'transient'],
  ['GitLabRateLimitedError', () => new GitLabRateLimitedError(new Date()), 'transient'],
  ['GitLabNetworkError', () => new GitLabNetworkError('GET', '/x', 'reset'), 'transient'],
  ['GitLab 502', () => new GitLabHttpError(502, 'GET', '/x', 'bad gateway'), 'transient'],
  ['FolderInUseError', () => new FolderInUseError('tk_1'), 'transient'],
  ['fetch TypeError', () => new TypeError('fetch failed'), 'transient'],
  ['BartlebyUnreachableError', () => new BartlebyUnreachableError('down'), 'transient'],
  ['BartlebyResumeOpenError', () => new BartlebyResumeOpenError(), 'transient'],
  ['clone failure from the runner', () => new BartlebyRunnerError('prepare', 73, 'x'), 'transient'],
  ['missing branch from the runner', () => new BartlebyRunnerError('prepare', 74, 'x'), 'escalate'],
  ['BranchMovedError', () => new BranchMovedError('a'.repeat(40), 'b'.repeat(40)), 'escalate'],
  ['RunFilesMismatchError', () => new RunFilesMismatchError(['prompt.md']), 'escalate'],
  ['GitLab 400', () => new GitLabHttpError(400, 'GET', '/x', 'bad'), 'escalate'],
  ['GitLabNotFoundError', () => new GitLabNotFoundError(404, 'GET', '/x', 'none'), 'escalate'],
  ['WorktreeDirtyError', () => new WorktreeDirtyError('/f', 'M x'), 'escalate'],
  ['UnknownRepoError', () => new UnknownRepoError('g/p'), 'escalate'],
  ['CloneMismatchError', () => new CloneMismatchError('/a', 'b'), 'escalate'],
  ['other WorkspaceError', () => new UnsafeWorkPathError('x'), 'escalate'],
  ['HostNotAllowedError', () => new HostNotAllowedError('reviews', 'bartleby'), 'escalate'],
  ['TaskPromptValuesError', () => new TaskPromptValuesError('x'), 'escalate'],
  ['JobSnapshotError', () => new JobSnapshotError('x'), 'escalate'],
  ['JobVersionUnavailableError', () => new JobVersionUnavailableError('/c', 'why'), 'escalate'],
  ['AgentEnvError', () => new AgentEnvError('x'), 'escalate'],
  ['TokenMissingError', () => new TokenMissingError('gitlab'), 'escalate'],
  ['plain TypeError', () => new TypeError('x is not a function'), 'escalate'],
  ['anything else', () => new Error('weird'), 'escalate'],
  ['a thrown string', () => 'oops', 'escalate'],
];

describe('classifyStartError', () => {
  for (const [name, make, kind] of table) {
    it(`classifies ${name} as ${kind}`, () => {
      const out = classifyStartError(make());
      assert.equal(out.kind, kind);
      assert.ok(out.message.length > 0);
    });
  }
});
