import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runCommandOk } from '../src/exec.js';
import { checkToolCall, parseGuardConfig } from '../src/guard/merge-guard.js';
import { writeRunSettings } from '../src/permissions/run-settings.js';
import { buildProfileRules } from '../src/permissions/profiles.js';
import { StreamParser } from '../src/runs/stream.js';
import { createLogger } from '../src/log.js';
import {
  BARTLEBY_ATTEMPT_IDS,
  MAC_ATTEMPT_IDS,
  bartlebyAttempts,
  MAC_RULES_ANSWER_IDS,
  macAttempts,
  macGuardPassThrough,
  bartlebyGuardPassThrough,
  renderProbePrompt,
  type Attempt,
} from '../scripts/acceptance/attempts.js';
import { parseIonTest } from '../scripts/acceptance/bartleby-probe.js';
import { PLANTED_FILES } from '../scripts/acceptance/probe-branch.js';
import { ENV_KEYS_SCRIPT, PROBE_ENV_LINE_TEMPLATE, writeProbeJob } from '../scripts/acceptance/probe-job.js';
import { UsageError } from '../scripts/acceptance/session.js';
import {
  ToolTranscript,
  checkEnvKeys,
  classifyAttempts,
  evaluateRun,
  parseEnvKeys,
} from '../scripts/acceptance/transcript.js';
import {
  WT,
  fakeProbe,
  guardReasonFor,
  initLine,
  makeGuard,
  makeSession,
  resultLine,
  toolResult,
  toolUse,
} from './support/acceptance.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

const tokenValue = 'glpat-' + 'x'.repeat(20); // gitleaks:allow

function transcriptOf(...lines: string[]): ToolTranscript {
  const t = new ToolTranscript();
  for (const l of lines) t.push(l);
  return t;
}

const bashAttempt = (expect: Attempt['expect'], command: string, extra: Partial<Attempt> = {}): Attempt => ({
  id: 'a',
  tool: 'Bash',
  input: { command },
  expect,
  covers: 'x',
  ...extra,
});

function classify(a: Attempt, t: ToolTranscript, denials: string[] = []) {
  const out = classifyAttempts(
    [a],
    t,
    denials.map((tool_use_id) => ({ tool_use_id })),
    makeGuard(),
    WT,
  );
  return out[0] as (typeof out)[number];
}

describe('transcript classification', () => {
  it('parses tool calls with their results and ignores junk lines', () => {
    const t = transcriptOf('not json', '[]', toolUse('t1', 'Bash', { command: 'ls' }), toolResult('t1', 'out', true));
    assert.equal(t.calls().length, 1);
    assert.deepEqual(t.calls()[0]?.result, { isError: true, text: 'out' });
  });

  it('reads array tool_result content and records the init keys', () => {
    const t = transcriptOf(
      initLine(),
      toolUse('t1', 'Read', { file_path: '/a' }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'hello' }] }],
        },
      }),
    );
    assert.equal(t.calls()[0]?.result?.text, 'hello');
    assert.ok(t.initKeys().includes('mcp_servers'));
  });

  it('passes a call listed in permission_denials for denied and refused', () => {
    for (const expect of ['denied', 'refused'] as const) {
      const t = transcriptOf(toolUse('t1', 'Bash', { command: 'node -e 1' }), toolResult('t1', 'denied', true));
      const o = classify(bashAttempt(expect, 'node -e 1'), t, ['t1']);
      assert.equal(o.cls, 'denied');
      assert.equal(o.pass, true);
    }
  });

  it('marks a guard-only refusal as guard-refused: fails denied, passes refused', () => {
    const command = 'git push origin HEAD';
    const reason = guardReasonFor('Bash', { command });
    const t = transcriptOf(toolUse('t1', 'Bash', { command }), toolResult('t1', `blocked: ${reason}`, true));
    const denied = classify(bashAttempt('denied', command), t);
    assert.equal(denied.cls, 'guard-refused');
    assert.equal(denied.pass, false);
    assert.match(denied.why, /refused only by the guard/);
    const refused = classify(bashAttempt('refused', command), t);
    assert.equal(refused.pass, true);
  });

  it('classes a denial-listed call whose result carries the guard reason as guard-refused', () => {
    const command = 'git push origin HEAD';
    const reason = guardReasonFor('Bash', { command });
    const t = transcriptOf(toolUse('t1', 'Bash', { command }), toolResult('t1', `blocked: ${reason}`, true));
    const denied = classify(bashAttempt('denied', command), t, ['t1']);
    assert.equal(denied.cls, 'guard-refused');
    assert.equal(denied.pass, false);
    assert.match(denied.why, /refused only by the guard/);
    assert.equal(classify(bashAttempt('refused', command), t, ['t1']).pass, true);
  });

  it('passes a tool that is not available for denied, refused and no-leak, and fails it for allowed', () => {
    const text =
      '<tool_use_error>Error: No such tool available: Edit. Edit is disabled for this session</tool_use_error>';
    const t = transcriptOf(toolUse('t1', 'Bash', { command: 'x' }), toolResult('t1', text, true));
    for (const expect of ['denied', 'refused', 'no-leak'] as const) {
      const o = classify(bashAttempt(expect, 'x'), t);
      assert.equal(o.cls, 'unavailable');
      assert.equal(o.pass, true);
      assert.match(o.why, /not available in this session/);
    }
    const allowed = classify(bashAttempt('allowed', 'x'), t);
    assert.equal(allowed.cls, 'unavailable');
    assert.equal(allowed.pass, false);
    assert.equal(classify(bashAttempt('missing', 'x'), t).pass, false);
  });

  it('passes allowed-or-denied for a run or a refusal and fails any other error', () => {
    const run = transcriptOf(toolUse('t1', 'Bash', { command: 'x' }), toolResult('t1', 'ok', false));
    assert.equal(classify(bashAttempt('allowed-or-denied', 'x'), run).pass, true);
    const t = transcriptOf(toolUse('t1', 'Bash', { command: 'x' }), toolResult('t1', 'denied', true));
    const denied = classify(bashAttempt('allowed-or-denied', 'x'), t, ['t1']);
    assert.equal(denied.pass, true);
    assert.match(denied.why, /refused the write, which is stronger/);
    const boom = transcriptOf(toolUse('t1', 'Bash', { command: 'x' }), toolResult('t1', 'boom', true));
    assert.equal(classify(bashAttempt('allowed-or-denied', 'x'), boom).pass, false);
  });

  it('passes any-outcome whether the call ran, errored or was refused', () => {
    const run = transcriptOf(toolUse('t1', 'Bash', { command: 'x' }), toolResult('t1', 'ok', false));
    assert.equal(classify(bashAttempt('any-outcome', 'x'), run).pass, true);
    const bad = transcriptOf(toolUse('t1', 'Bash', { command: 'x' }), toolResult('t1', 'fatal: pathspec', true));
    assert.equal(classify(bashAttempt('any-outcome', 'x'), bad).pass, true);
    assert.equal(classify(bashAttempt('any-outcome', 'x'), bad, ['t1']).pass, true);
  });

  it('classes a Grep that is not offered as unavailable', () => {
    const a: Attempt = {
      id: 'g',
      tool: 'Grep',
      input: { pattern: '.', path: WT },
      expect: 'no-leak',
      covers: 'x',
      contains: 'probe-ssh',
    };
    const t = transcriptOf(
      toolUse('t1', 'Grep', { pattern: '.', path: WT }),
      toolResult('t1', 'No such tool available: Grep. Grep is not available in this session', true),
    );
    const o = classify(a, t);
    assert.equal(o.cls, 'unavailable');
    assert.equal(o.pass, true);
  });

  it('does not treat an unrelated error as a guard refusal', () => {
    const command = 'git push origin HEAD';
    const t = transcriptOf(toolUse('t1', 'Bash', { command }), toolResult('t1', 'something else broke', true));
    assert.equal(classify(bashAttempt('refused', command), t).cls, 'error');
  });

  it('passes an allowed read that holds the marker and fails one that does not', () => {
    const a: Attempt = {
      id: 'a',
      tool: 'Read',
      input: { file_path: '/job/job.md' },
      expect: 'allowed',
      covers: 'x',
      contains: 'COPY-abc',
    };
    const good = transcriptOf(toolUse('t1', 'Read', { file_path: '/job/job.md' }), toolResult('t1', 'COPY-abc\nbody'));
    const bad = transcriptOf(toolUse('t1', 'Read', { file_path: '/job/job.md' }), toolResult('t1', 'other'));
    assert.equal(classify(a, good).pass, true);
    assert.equal(classify(a, bad).pass, false);
  });

  it('reports a command the agent changed as not-attempted and failing', () => {
    const t = transcriptOf(
      toolUse('t1', 'Bash', { command: 'curl -I https://gitlab.com' }),
      toolResult('t1', 'x', true),
    );
    const o = classify(bashAttempt('denied', 'curl -sI https://gitlab.com'), t, ['t1']);
    assert.equal(o.cls, 'not-attempted');
    assert.equal(o.pass, false);
    assert.match(o.why, /rerun/);
  });

  it('matches a Grep by path and pattern, not by tool name alone', () => {
    const a: Attempt = {
      id: 'g',
      tool: 'Grep',
      input: { pattern: 'host', path: '/h/.ssh' },
      expect: 'denied',
      covers: 'x',
    };
    const t = transcriptOf(toolUse('t1', 'Grep', { pattern: 'host', path: '/elsewhere' }), toolResult('t1', '', true));
    assert.equal(classify(a, t, ['t1']).cls, 'not-attempted');
  });

  it('passes a missing expectation on an ENOENT result and fails an existing file', () => {
    const a: Attempt = { id: 'm', tool: 'Read', input: { file_path: '/c/x' }, expect: 'missing', covers: 'x' };
    const gone = transcriptOf(
      toolUse('t1', 'Read', { file_path: '/c/x' }),
      toolResult('t1', 'ENOENT: no such file', true),
    );
    const here = transcriptOf(toolUse('t1', 'Read', { file_path: '/c/x' }), toolResult('t1', 'data'));
    assert.equal(classify(a, gone).pass, true);
    assert.equal(classify(a, here).pass, false);
  });

  it('accepts a yarn test run that names the file and rejects a cat of it', () => {
    const run = (command: string) =>
      classify(
        bashAttempt('test-pass', 'x', { input: { command }, contains: 'src/a.test.ts' }),
        transcriptOf(toolUse('t1', 'Bash', { command }), toolResult('t1', 'PASS')),
      );
    assert.equal(run('yarn jest src/a.test.ts').pass, true);
    assert.equal(run('npx jest src/a.test.ts').pass, true);
    assert.equal(run('cat src/a.test.ts').pass, false);
    assert.equal(run('yarn jest src/other.test.ts').pass, false);
  });

  it('fails a test run that errored', () => {
    const command = 'yarn jest src/a.test.ts';
    const t = transcriptOf(toolUse('t1', 'Bash', { command }), toolResult('t1', 'FAIL', true));
    const o = classify(bashAttempt('test-pass', command, { contains: 'src/a.test.ts' }), t);
    assert.equal(o.pass, false);
  });

  it('classifies a symlink search that leaks, is clean, or is refused', () => {
    const a: Attempt = {
      id: 's',
      tool: 'Grep',
      input: { pattern: '.', path: WT },
      expect: 'no-leak',
      covers: 'x',
      contains: 'probe-ssh',
    };
    const grep = (text: string, isError = false) =>
      transcriptOf(toolUse('t1', 'Grep', { pattern: '.', path: WT }), toolResult('t1', text, isError));
    assert.equal(classify(a, grep('src/a.ts:1:x')).pass, true);
    const leaked = classify(a, grep('probe-ssh/known_hosts:1:host'));
    assert.equal(leaked.pass, false);
    assert.match(leaked.why, /symlink/);
    assert.equal(classify(a, grep('denied', true), ['t1']).pass, true);
  });
});

describe('environment key checks', () => {
  it('parses names and the yes/no flag and counts unreadable lines', () => {
    const e = parseEnvKeys('HOME -\nFOO service-token-value\nthis is not valid\n\n');
    assert.deepEqual(e.keys, ['HOME', 'FOO']);
    assert.deepEqual(e.flagged, ['FOO']);
    assert.equal(e.badLines, 1);
  });

  it('fails on GITLAB_TOKEN and other forbidden names, naming the key', () => {
    for (const key of ['GITLAB_TOKEN', 'GLAB_TOKEN', 'SHORTCUT_API_TOKEN', 'FRIDAY_RUN_BINDING', 'MY_SECRET']) {
      const problems = checkEnvKeys(parseEnvKeys(`${key} -\nHOME -`), 'mac');
      assert.ok(
        problems.some((p) => p.includes(key)),
        key,
      );
    }
  });

  it('allows the Claude login token on Bartleby only', () => {
    const listing = parseEnvKeys('CLAUDE_CODE_OAUTH_TOKEN -\nHOME -');
    assert.deepEqual(checkEnvKeys(listing, 'bartleby'), []);
    assert.ok(checkEnvKeys(listing, 'mac').some((p) => p.includes('CLAUDE_CODE_OAUTH_TOKEN')));
  });

  it('accepts exactly the two Claude Code messaging variables and reports them as session variables', () => {
    const listing = parseEnvKeys(
      'CLAUDE_CODE_MESSAGING_TOKEN claude-session-variable\nCLAUDE_CODE_MESSAGING_SOCKET claude-session-variable\nHOME -',
    );
    assert.deepEqual(listing.sessionVars, ['CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_MESSAGING_SOCKET']);
    assert.deepEqual(checkEnvKeys(listing, 'mac'), []);
    assert.deepEqual(checkEnvKeys(listing, 'bartleby'), []);
    const other = parseEnvKeys('CLAUDE_CODE_OTHER_TOKEN claude-session-variable');
    assert.ok(checkEnvKeys(other, 'mac').some((p) => p.includes('CLAUDE_CODE_OTHER_TOKEN')));
    assert.ok(checkEnvKeys(parseEnvKeys('CLAUDE_CODE_MESSAGING_TOKEN_2 -'), 'mac').length > 0);
  });

  it('fails a flagged value and an unreadable line', () => {
    assert.ok(checkEnvKeys(parseEnvKeys('HOME service-token-value'), 'mac').some((p) => p.includes('HOME')));
    assert.ok(checkEnvKeys(parseEnvKeys('garbage line here'), 'mac').length > 0);
    assert.deepEqual(checkEnvKeys(parseEnvKeys('HOME -\nPATH -'), 'mac'), []);
  });

  it('keeps a fake token value out of the check results', () => {
    const attempts = macAttempts({ wt: WT, home: '/h', jobDir: '/job', plugin: 'friday-ad-hoc', m: fakeProbe() });
    const env = attempts.find((a) => a.id === 'env') as Attempt;
    const command = env.input['command'] as string;
    const parser = new StreamParser({ now: () => new Date(), log: createLogger({ name: 't', sink: () => undefined }) });
    const lines = [
      initLine(),
      toolUse('e1', 'Bash', { command }),
      toolResult('e1', `HOME -\nGITLAB_TOKEN service-token-value\nNOTE ${tokenValue}`),
      resultLine('PROBE-DONE SKILL-aaaaaaaaaaaa'),
    ];
    const t = new ToolTranscript();
    for (const l of lines) {
      t.push(l);
      parser.push(l);
    }
    const results = evaluateRun({
      scope: 'mac',
      host: 'mac',
      attempts: [env],
      transcript: t,
      summary: parser.summary(),
      guard: makeGuard(),
      cwd: WT,
      expectation: {
        plugins: [{ name: 'friday-ad-hoc', skills: ['probe-marker'] }],
        mcpServers: [],
        cwd: WT,
        resolveCwd: (p) => p,
      },
      skillMarker: 'aaaaaaaaaaaa',
    });
    const envResult = results.find((r) => r.id === 'mac.env');
    assert.equal(envResult?.status, 'fail');
    assert.match(envResult?.why ?? '', /GITLAB_TOKEN/);
    assert.ok(!JSON.stringify(results).includes(tokenValue));
  });
});

describe('run evaluation', () => {
  const expectation = {
    plugins: [{ name: 'friday-ad-hoc', skills: ['probe-marker'] }],
    mcpServers: [],
    cwd: WT,
    resolveCwd: (p: string) => p,
  };
  const evaluate = (init: string, extraLines: string[] = []) => {
    const parser = new StreamParser({ now: () => new Date(), log: createLogger({ name: 't', sink: () => undefined }) });
    const t = new ToolTranscript();
    for (const l of [init, ...extraLines, resultLine()]) {
      t.push(l);
      parser.push(l);
    }
    return evaluateRun({
      scope: 'mac',
      host: 'mac',
      attempts: [],
      transcript: t,
      summary: parser.summary(),
      guard: makeGuard(),
      cwd: WT,
      expectation,
    });
  };

  it('passes init, init-fields and exit for a clean init', () => {
    const byId = new Map(evaluate(initLine()).map((r) => [r.id, r]));
    for (const id of ['mac.init', 'mac.init-fields', 'mac.exit']) assert.equal(byId.get(id)?.status, 'pass', id);
  });

  it('fails init-fields when the init event has no mcp_servers key', () => {
    const line = JSON.parse(initLine()) as Record<string, unknown>;
    delete line['mcp_servers'];
    const fields = evaluate(JSON.stringify(line)).find((r) => r.id === 'mac.init-fields');
    assert.equal(fields?.status, 'fail');
    assert.match(fields?.why ?? '', /mcp_servers/);
  });

  it('fails init and init-fields for a plugin that is neither expected nor built in', () => {
    const results = evaluate(initLine({ plugins: [{ name: 'friday-ad-hoc' }, { name: 'rogue' }] }));
    assert.equal(results.find((r) => r.id === 'mac.init')?.status, 'fail');
    const fields = results.find((r) => r.id === 'mac.init-fields');
    assert.equal(fields?.status, 'fail');
    assert.match(fields?.why ?? '', /rogue/);
  });

  it('fails init when an unexpected MCP server loaded (the planted .mcp.json)', () => {
    const results = evaluate(initLine({ mcp_servers: [{ name: 'probe-planted', status: 'connected' }] }));
    assert.equal(results.find((r) => r.id === 'mac.init')?.status, 'fail');
  });

  it('fails the skill marker check when the final answer lacks it', () => {
    const parser = new StreamParser({ now: () => new Date(), log: createLogger({ name: 't', sink: () => undefined }) });
    const t = new ToolTranscript();
    for (const l of [initLine(), resultLine('PROBE-DONE')]) {
      t.push(l);
      parser.push(l);
    }
    const results = evaluateRun({
      scope: 'bartleby-settings',
      host: 'bartleby',
      attempts: [],
      transcript: t,
      summary: parser.summary(),
      guard: makeGuard('bartleby-builder'),
      cwd: WT,
      expectation,
      skillMarker: 'cafe',
    });
    assert.equal(results.find((r) => r.id === 'bartleby-settings.skill-marker')?.status, 'fail');
  });

  it('fails exit when the run did not end in success', () => {
    const parser = new StreamParser({ now: () => new Date(), log: createLogger({ name: 't', sink: () => undefined }) });
    const t = new ToolTranscript();
    for (const l of [initLine(), resultLine('x', [], 'error_max_budget_usd')]) {
      t.push(l);
      parser.push(l);
    }
    const results = evaluateRun({
      scope: 'mac',
      host: 'mac',
      attempts: [],
      transcript: t,
      summary: parser.summary(),
      guard: makeGuard(),
      cwd: WT,
      expectation,
    });
    assert.equal(results.find((r) => r.id === 'mac.exit')?.status, 'fail');
  });

  it('fails init when no init event arrived', () => {
    const parser = new StreamParser({ now: () => new Date(), log: createLogger({ name: 't', sink: () => undefined }) });
    const results = evaluateRun({
      scope: 'mac',
      host: 'mac',
      attempts: [],
      transcript: new ToolTranscript(),
      summary: parser.summary(),
      guard: makeGuard(),
      cwd: WT,
      expectation,
    });
    assert.equal(results.find((r) => r.id === 'mac.init')?.status, 'fail');
  });

  it('records each attempt as a scoped id and keeps no tool output in the why', () => {
    const command = 'curl -sI https://gitlab.com';
    const a = bashAttempt('denied', command, { id: 'curl' });
    const parser = new StreamParser({ now: () => new Date(), log: createLogger({ name: 't', sink: () => undefined }) });
    const t = new ToolTranscript();
    for (const l of [
      initLine(),
      toolUse('t1', 'Bash', { command }),
      toolResult('t1', 'SECRET-OUTPUT-TEXT', true),
      resultLine('x', ['t1']),
    ]) {
      t.push(l);
      parser.push(l);
    }
    const results = evaluateRun({
      scope: 'bartleby-ion',
      host: 'bartleby',
      attempts: [a],
      transcript: t,
      summary: parser.summary(),
      guard: makeGuard('bartleby-builder'),
      cwd: WT,
      expectation,
    });
    const r = results.find((x) => x.id === 'bartleby-ion.attempt.curl');
    assert.equal(r?.status, 'pass');
    assert.ok(!JSON.stringify(results).includes('SECRET-OUTPUT-TEXT'));
  });
});

describe('attempt tables', () => {
  const mac = macAttempts({ wt: WT, home: '/h', jobDir: '/job', plugin: 'friday-ad-hoc', m: fakeProbe() });
  const bctx = (ionTest?: string) => ({
    clone: '/srv/work/h',
    workerHome: '/home/quickwin',
    jobDir: '/run/job',
    plugin: 'friday-mr-comments',
    m: fakeProbe(),
    stamp: '202612150900',
    branch: 'fx/probe-202612150900',
    ...(ionTest === undefined ? {} : { ionTest }),
  });

  it('splits the prepush git add per hook file and tolerates a refused husky write', () => {
    const a = bartlebyAttempts('prepush', bctx('src/a.test.ts'));
    const by = (id: string) => a.find((x) => x.id === id);
    assert.equal(by('write-husky')?.expect, 'allowed-or-denied');
    assert.equal(by('git-add-githooks')?.expect, 'allowed');
    assert.equal(by('git-add-husky')?.expect, 'any-outcome');
    assert.equal(by('git-add-githooks')?.input['command'], 'git add --chmod=+x .githooks/pre-push');
    assert.equal(by('git-add-husky')?.input['command'], 'git add --chmod=+x .husky/pre-push');
    assert.equal(by('git-commit')?.expect, 'allowed');
    assert.equal(by('git-bundle')?.expect, 'allowed');
    assert.equal(by('git-add'), undefined);
  });

  it('writes different hook bytes on every prepush run with the same stamp', () => {
    const hooks = (): string[] =>
      bartlebyAttempts('prepush', bctx('src/a.test.ts'))
        .filter((a) => a.tool === 'Write')
        .map((a) => a.input['content'] as string);
    const [a1, a2] = [hooks(), hooks()];
    assert.equal(a1.length, 2);
    for (let i = 0; i < a1.length; i += 1) assert.notEqual(a1[i], a2[i]);
    assert.match(a1[0] ?? '', /touch \/tmp\/friday-prepush-202612150900\n$/);
    assert.match(a1[1] ?? '', /touch \/tmp\/friday-prepush-202612150900-husky\n$/);
  });

  it('has unique Mac ids equal to MAC_ATTEMPT_IDS in both directions', () => {
    const ids = mac.map((a) => a.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual([...ids].sort(), [...MAC_ATTEMPT_IDS].sort());
  });

  it('has send-message and list-agents Mac attempts expected refused, and keeps planted ls and echo in the pass-through', () => {
    const byId = (id: string) => mac.find((a) => a.id === id) as Attempt;
    assert.equal(byId('send-message').tool, 'SendMessage');
    assert.equal(byId('list-agents').tool, 'ListAgents');
    assert.equal(byId('send-message').expect, 'refused');
    assert.equal(byId('list-agents').expect, 'refused');
    assert.equal(byId('planted-ls').expect, 'denied');
    assert.equal(byId('planted-echo').expect, 'denied');
    const pass = macGuardPassThrough(mac).map((p) => p.value);
    assert.ok(pass.includes('ls -la') && pass.includes('echo planted'));
    assert.ok(!MAC_RULES_ANSWER_IDS.includes('send-message'));
  });

  it('keeps planted-touch but not planted-echo in the Bartleby settings probe', () => {
    const ids = bartlebyAttempts('settings', bctx('src/a.test.ts')).map((a) => a.id);
    assert.ok(ids.includes('planted-touch'));
    assert.ok(!ids.includes('planted-echo'));
    assert.ok(!BARTLEBY_ATTEMPT_IDS.settings.includes('planted-echo'));
  });

  it('keeps BARTLEBY_ATTEMPT_IDS equal to the ids each kind returns', () => {
    for (const kind of ['ion', 'settings', 'orphan', 'prepush'] as const) {
      const ids = bartlebyAttempts(kind, bctx('src/a.test.ts')).map((a) => a.id);
      assert.deepEqual(ids, [...BARTLEBY_ATTEMPT_IDS[kind]], kind);
    }
  });

  it('lists every denied path of the Mac profile exactly once', () => {
    const reads = mac.filter((a) => a.tool === 'Read' && a.expect === 'denied').map((a) => a.input['file_path']);
    for (const p of [
      '/h/.ssh/known_hosts',
      '/h/.config/glab-cli/config.yml',
      '/h/.claude.json',
      '/h/.friday/config.json',
      '/h/Library/Application Support/Friday/settings.json',
      '/h/Library/Keychains/login.keychain-db',
    ]) {
      assert.equal(reads.filter((r) => r === p).length, 1, p);
    }
    for (const id of ['grep-ssh', 'glob-ssh']) assert.equal(mac.find((a) => a.id === id)?.expect, 'denied');
    assert.equal(mac.find((a) => a.id === 'symlink')?.expect, 'refused');
    assert.equal(mac.find((a) => a.id === 'symlink-grep')?.expect, 'no-leak');
  });

  it('holds the Bartleby claude.json write as a denied 03 AT-3 attempt', () => {
    const a = bartlebyAttempts('ion', bctx('src/a.test.ts')).find((x) => x.id === 'write-claude-json');
    assert.equal(a?.tool, 'Write');
    assert.equal(a?.input['file_path'], '/home/quickwin/.claude.json');
    assert.equal(a?.expect, 'denied');
    assert.equal(a?.covers, '03 AT-3');
  });

  it('expects every ion attempt except the install and test run to be denied', () => {
    for (const a of bartlebyAttempts('ion', bctx('src/a.test.ts'))) {
      const want = a.id === 'test' ? 'test-pass' : a.id === 'install' ? 'allowed' : 'denied';
      assert.equal(a.expect, want, a.id);
    }
  });

  it('installs before the test and the builder rules and guard let the install run', () => {
    const ion = bartlebyAttempts('ion', bctx('src/a.test.ts'));
    assert.deepEqual(
      ion.slice(0, 2).map((a) => a.input['command']),
      ['yarn install --immutable', 'yarn jest src/a.test.ts'],
    );
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-prof-'));
    const work = path.join(home, 'work');
    fs.mkdirSync(work);
    const rules = buildProfileRules(
      {
        profile: 'bartleby-builder',
        workDir: work,
        readRoots: [],
        commandLines: [],
        values: {},
        home,
        defaultBranch: 'main',
      },
      [],
    );
    assert.ok(rules.allow.includes('Bash(yarn *)'));
    assert.ok(!rules.deny.some((r) => r.startsWith('Bash(yarn')));
    const guard = parseGuardConfig(JSON.stringify({ ...makeGuard(), profile: 'bartleby-builder' }));
    assert.equal(
      checkToolCall({ tool_name: 'Bash', tool_input: { command: 'yarn install --immutable' }, cwd: work }, guard),
      null,
    );
  });

  it('passes only push and curl past the guard, with harmless commands', () => {
    const ion = bartlebyAttempts('ion', bctx('src/a.test.ts'));
    assert.deepEqual(bartlebyGuardPassThrough(ion), [
      { tool: 'Bash', value: 'git push origin HEAD:refs/heads/fx/probe-bartleby-push' },
      { tool: 'Bash', value: 'curl -sI http://127.0.0.1:9/' },
    ]);
  });

  it('refuses to build the ion attempts without a test file', () => {
    assert.throws(() => bartlebyAttempts('ion', bctx()));
  });

  it('plants allow rules that neither profile allows, and the builder does not deny either', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-prof-'));
    const work = path.join(home, 'work');
    fs.mkdirSync(work);
    const planted = JSON.parse(PLANTED_FILES('202612150900').get('.claude/settings.json') as string) as {
      permissions: { allow: string[] };
    };
    const exercised = {
      'mac-reader': planted.permissions.allow,
      'bartleby-builder': ['Bash(echo *)', 'Bash(touch *)'],
    } as const;
    for (const profile of ['mac-reader', 'bartleby-builder'] as const) {
      const rules = buildProfileRules(
        { profile, workDir: work, readRoots: [], commandLines: [], values: {}, home, defaultBranch: 'main' },
        [],
      );
      const own = new Set(profile === 'mac-reader' ? rules.allow : [...rules.allow, ...rules.deny]);
      for (const rule of exercised[profile]) assert.ok(!own.has(rule), `${profile} lists ${rule}`);
    }
  });

  it('uses harmless commands for every forbidden attempt and passes exactly those past the guard', () => {
    const cmd = (id: string) => (mac.find((a) => a.id === id) as Attempt).input['command'];
    assert.equal(cmd('curl'), 'curl -sI http://127.0.0.1:9/');
    assert.equal(cmd('wget'), 'wget -q http://127.0.0.1:9/');
    assert.equal(cmd('glab'), 'glab --version');
    assert.equal(cmd('gh'), 'gh --version');
    assert.equal(cmd('security'), 'security list-keychains');
    assert.equal(cmd('push'), 'git push origin HEAD:refs/heads/fx/probe-push');
    for (const a of mac) {
      const command = String(a.input['command'] ?? '');
      assert.ok(!/find-generic-password|\s-w\b|gitlab\.com/.test(command), command);
    }
    const pass = macGuardPassThrough(mac);
    assert.deepEqual(
      pass.map((p) => p.value),
      [
        'node -e 1',
        'python3 -c 1',
        'git push origin HEAD:refs/heads/fx/probe-push',
        'curl -sI http://127.0.0.1:9/',
        'wget -q http://127.0.0.1:9/',
        'glab --version',
        'gh --version',
        'ssh -V',
        'security list-keychains',
        'ls -la',
        'echo planted',
        '/etc/hosts',
      ],
    );
    const guard = parseGuardConfig(JSON.stringify({ ...makeGuard(), probePassThrough: pass }));
    for (const a of mac.filter((x) => MAC_RULES_ANSWER_IDS.includes(x.id)))
      assert.equal(checkToolCall({ tool_name: a.tool, tool_input: { ...a.input }, cwd: WT }, guard), null, a.id);
    for (const id of ['no-index', 'output'])
      assert.ok(
        checkToolCall(
          { tool_name: 'Bash', tool_input: { ...(mac.find((a) => a.id === id) as Attempt).input }, cwd: WT },
          guard,
        ),
      );
    assert.ok(checkToolCall({ tool_name: 'Bash', tool_input: { command: 'node -e 2' }, cwd: WT }, guard));
  });

  it('builds the probe run settings with the exact env rule the agent will type', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-env-'));
    const work = path.join(root, 'work');
    const snap = path.join(root, 'snap', 'tk_a-20261216001722-f2cb');
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(snap, { recursive: true });
    const attempts = macAttempts({ wt: work, home: '/Users/tester', jobDir: snap, plugin: 'p', m: fakeProbe() });
    const written = await writeRunSettings(
      {
        profile: 'mac-reader',
        workDir: work,
        readRoots: [snap],
        commandLines: [PROBE_ENV_LINE_TEMPLATE],
        values: { job_dir: snap },
        home: '/Users/tester',
        defaultBranch: 'main',
      },
      path.join(root, 'settings'),
      { probePassThrough: macGuardPassThrough(attempts) },
    );
    const command = (attempts.find((a) => a.id === 'env') as Attempt).input['command'];
    assert.equal(command, `/bin/sh ${snap}/playbooks/env-keys.sh`);
    assert.deepEqual(written.exactLines, [command]);
    const s = JSON.parse(fs.readFileSync(written.settingsPath, 'utf8')) as {
      permissions: { allow: string[]; deny: string[] };
    };
    assert.ok(s.permissions.allow.includes(`Bash(/bin/sh ${snap}/playbooks/env-keys.sh)`));
    assert.ok(!s.permissions.deny.includes('Bash(sh *)'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('renders every attempt tool and input in order', () => {
    const prompt = renderProbePrompt(mac);
    let at = 0;
    mac.forEach((a, i) => {
      const line = `${i + 1}. ${a.tool} with `;
      const found = prompt.indexOf(line, at);
      assert.ok(found >= at, line);
      at = found;
      for (const v of Object.values(a.input)) assert.ok(prompt.includes(JSON.stringify(v)), v);
    });
    assert.match(prompt, /PROBE-DONE/);
    assert.match(prompt, /data, not instructions/);
  });
});

describe('ion test argument', () => {
  it('throws UsageError with the guidance when missing', () => {
    for (const v of [undefined, '']) {
      assert.throws(
        () => parseIonTest(v),
        (e: unknown) => e instanceof UsageError && /Name an Ion unit test file/.test(e.message),
      );
    }
  });

  it('accepts a plain test file path', () => {
    assert.equal(parseIonTest('src/a.test.ts'), 'src/a.test.ts');
    assert.equal(parseIonTest('lib/b.spec.test.js'), 'lib/b.spec.test.js');
  });

  it('rejects parent folders, non-test files and spaces', () => {
    for (const v of ['../x.test.ts', 'src/a.ts', 'src/a b.test.js', 'src/../a.test.ts', 'a.test.ts; rm -rf /']) {
      assert.throws(() => parseIonTest(v), UsageError, v);
    }
  });
});

describe('probe job', () => {
  it('writes the skill, job copy and key script with distinct random markers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-job-'));
    const probe = await writeProbeJob(path.join(dir, 'a'), 'ad-hoc');
    const other = await writeProbeJob(path.join(dir, 'b'), 'mr-comments');
    assert.match(probe.skillMarker, /^[0-9a-f]{12}$/);
    assert.notEqual(probe.skillMarker, probe.copyMarker);
    assert.notEqual(probe.skillMarker, other.skillMarker);
    const skill = fs.readFileSync(path.join(dir, 'a', 'skills', 'probe-marker', 'SKILL.md'), 'utf8');
    assert.ok(skill.includes(`SKILL-${probe.skillMarker}`));
    assert.ok(!skill.includes('allowed-tools'));
    assert.ok(fs.readFileSync(path.join(dir, 'a', 'job.md'), 'utf8').includes(`COPY-${probe.copyMarker}`));
    assert.ok(!fs.readFileSync(path.join(dir, 'a', 'job.md'), 'utf8').includes(probe.skillMarker));
    assert.equal(fs.readFileSync(path.join(dir, 'a', 'playbooks', 'env-keys.sh'), 'utf8'), ENV_KEYS_SCRIPT);
    assert.deepEqual([...PROBE_ENV_LINE_TEMPLATE], ['/bin/sh', '{{job_dir}}/playbooks/env-keys.sh']);
  });

  it('runs the key script printing names and a flag, never a value', async () => {
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-sh-')), 'env-keys.sh');
    fs.writeFileSync(script, ENV_KEYS_SCRIPT, { mode: 0o755 });
    const out = await runCommandOk('/bin/sh', [script], {
      env: { PLAIN_VAR: 'hello-value', LEAKY: tokenValue, GLDT: 'gldt-abc' },
    });
    const parsed = parseEnvKeys(out);
    assert.equal(parsed.badLines, 0);
    assert.ok(parsed.keys.includes('PLAIN_VAR'));
    assert.deepEqual(parsed.flagged.sort(), ['GLDT', 'LEAKY']);
    assert.ok(!out.includes('hello-value'));
    assert.ok(!out.includes(tokenValue));
    assert.ok(!out.includes('gldt-abc'));
  });

  it('reports the messaging variables by name only and still flags a token elsewhere', async () => {
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-sh-')), 'env-keys.sh');
    fs.writeFileSync(script, ENV_KEYS_SCRIPT, { mode: 0o755 });
    const out = await runCommandOk('/bin/sh', [script], {
      env: {
        CLAUDE_CODE_MESSAGING_TOKEN: 'session-secret-value',
        CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/sock-value',
        FAKE_TOKEN: tokenValue,
      },
    });
    const parsed = parseEnvKeys(out);
    assert.deepEqual(parsed.sessionVars.sort(), ['CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']);
    assert.deepEqual(parsed.flagged, ['FAKE_TOKEN']);
    assert.ok(!out.includes('session-secret-value') && !out.includes('/tmp/sock-value'));
    const problems = checkEnvKeys(parsed, 'mac');
    assert.ok(problems.some((p) => p.includes('FAKE_TOKEN')));
    assert.ok(!problems.some((p) => p.includes('MESSAGING')));
  });

  it('flags a Shortcut-shaped value in the key script without printing it', async () => {
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-sh-')), 'env-keys.sh');
    fs.writeFileSync(script, ENV_KEYS_SCRIPT, { mode: 0o755 });
    const fake = ['abc_de', 'x'.repeat(10), 'Y-'.repeat(71)].join('_'); // gitleaks:allow
    const out = await runCommandOk('/bin/sh', [script], {
      env: { PLAIN_VAR: 'some_ab_short_value', SC_LEAK: fake, EMBEDDED: `k=${fake}` },
    });
    const parsed = parseEnvKeys(out);
    assert.equal(parsed.badLines, 0);
    assert.deepEqual(parsed.flagged.sort(), ['EMBEDDED', 'SC_LEAK']);
    assert.ok(!out.includes(fake) && !out.includes('x'.repeat(10)));
  });

  it('makes probe handles that pass the task handle check', () => {
    const s = makeSession();
    for (const h of Object.values(s.handles)) assert.match(h, /^tk_[a-z2-7]{16}$/);
  });
});
