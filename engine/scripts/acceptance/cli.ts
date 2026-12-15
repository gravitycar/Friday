import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callEngine } from '../../src/api/client.js';
import type { JobKey, MethodName, ParamsOf, ResultOf } from '../../src/api/contract.js';
import { BartlebyRemote } from '../../src/bartleby/remote.js';
import { KeychainTokenStore } from '../../src/credentials/tokens.js';
import { runCommandOk } from '../../src/exec.js';
import { createGitLabClient } from '../../src/gitlab/client.js';
import { createLogger, type Logger } from '../../src/log.js';
import { workRoot } from '../../src/paths.js';
import { resolveClaudeBin } from '../../src/queue/mac-host.js';
import { LABEL, domain } from '../../src/service/launchd.js';
import { loadEngineSettings, type EngineSettingsFile } from '../../src/settings/engine-settings.js';
import { CloneManager } from '../../src/workspace/clones.js';
import { glabApi } from '../friday-tests/api.js';
import { defaultRepoRoot, fixtureRemote, projectPath } from '../friday-tests/config.js';
import { WorkClone } from '../friday-tests/git.js';
import { deleteFixtureMr, type FixtureMr } from '../friday-tests/manage.js';
import { repoSnapshot } from '../friday-tests/snapshot.js';
import { runOwnershipAudit } from './audit.js';
import {
  checkPrepareRefused,
  parseIonTest,
  runBartlebyProbe,
  specFor,
  type BartlebyProbeDeps,
} from './bartleby-probe.js';
import {
  findSessionFile,
  sqliteEngineReader,
  verifyCommentSorting,
  verifyConflictRebase,
  verifyFix,
  verifyPipeline,
  verifyResumeReleased,
  verifyResumeWait,
  verifyReview,
  type CheckDeps,
} from './live-checks.js';
import {
  ARMABLE_JOBS,
  adoptPendingRestore,
  armJob,
  assertNoPendingRestore,
  describeStatus,
  disarmAll,
  restoreScope,
  scopeToTestProject,
  type LiveDeps,
} from './live-scope.js';
import { runMacProbe } from './mac-probe.js';
import { assertBartlebyReady, assertEngineIdle, assertFixturesSeeded, readSeedFile } from './preflight.js';
import { setupProbeBranch } from './probe-branch.js';
import { runPrePushCheck } from './prepush.js';
import { verdictOf, writeReport, type CheckResult } from './report.js';
import {
  UsageError,
  newProbeHandle,
  openSession,
  replaceResults,
  saveSession,
  sessionsRoot,
  type Session,
} from './session.js';

const USAGE = `Usage: npm run acceptance -- <command>
  preflight                          check the engine, the fixtures and Bartleby
  probe setup                        plant the probe branch and merge request
  probe mac                          run the Mac probe agent
  probe bartleby --ion-test <file>   run the Bartleby probes (an Ion unit test file is required)
  probe prepush                      run the pre-push probe and the push check
  probe teardown                     delete the probe merge request and branch
  live scope | live restore          limit the engine to the test project, or undo it
  live arm <job> | live disarm       arm a job for a live run (${ARMABLE_JOBS.join(', ')}), or undo it
  live status                        show what is still changed
  live verify <review|comments|fix|rebase|pipeline|resume-wait|resume-released>
  report                             write report.md and report.json`;

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

type EngineCall = <M extends MethodName>(method: M, params: ParamsOf<M>) => Promise<ResultOf<M>>;
const call: EngineCall = (method, params) => callEngine(method, params);

function logger(): Logger {
  return createLogger({ name: 'acceptance', file: path.join(sessionsRoot(), 'acceptance.log') });
}

function printResults(results: readonly CheckResult[]): boolean {
  for (const r of results) out(`${r.status.toUpperCase().padEnd(7)} ${r.id}: ${r.why}`);
  return results.every((r) => r.status !== 'fail');
}

async function guarded(
  scope: string,
  host: CheckResult['host'],
  fn: () => Promise<CheckResult[]>,
): Promise<CheckResult[]> {
  try {
    return await fn();
  } catch (e) {
    return [
      { id: `${scope}.error`, covers: [], host, status: 'fail', why: e instanceof Error ? e.message : String(e) },
    ];
  }
}

function remoteFor(settings: EngineSettingsFile, log: Logger): BartlebyRemote {
  return new BartlebyRemote({ host: () => settings.bartleby.ssh_host, log: log.child('bartleby') });
}

function liveDeps(s: Session): LiveDeps {
  return {
    call,
    assertIdle: () => assertEngineIdle(() => call('engine.status', {})),
    save: () => saveSession(s),
    restartEngine: async () => {
      await runCommandOk('/bin/launchctl', ['kickstart', '-k', `${domain(process.getuid?.() ?? 0)}/${LABEL}`], {
        timeoutMs: 30_000,
      });
    },
  };
}

function option(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

async function probeSetup(): Promise<number> {
  await assertNoPendingRestore();
  const s = await openSession({ create: true });
  const api = glabApi();
  await assertFixturesSeeded(api);
  const made = await setupProbeBranch(s, {
    api,
    snapshot: repoSnapshot(defaultRepoRoot()),
    settings: () => loadEngineSettings(),
  });
  await saveSession(s);
  out(`Probe branch ${made.branch}, merge request !${made.iid}.`);
  return 0;
}

async function probeTeardown(): Promise<number> {
  const s = await openSession();
  if (s.probeMr === null || s.probeBranch === null) {
    out('No probe merge request to remove.');
    return 0;
  }
  const api = glabApi();
  const mr = await api.get<FixtureMr>(`${projectPath()}/merge_requests/${s.probeMr}`);
  await deleteFixtureMr(api, mr);
  const clone = await WorkClone.open(fixtureRemote());
  try {
    await clone.deleteRemoteBranch(s.probeBranch);
  } finally {
    await clone.dispose();
  }
  s.probeMr = null;
  s.probeBranch = null;
  await saveSession(s);
  out('Probe merge request and branch removed.');
  return 0;
}

async function probeMac(): Promise<number> {
  const settings = await loadEngineSettings();
  const s = await openSession();
  const log = logger();
  await assertEngineIdle(() => call('engine.status', {}));
  await assertFixturesSeeded(glabApi());
  const claudeBin = resolveClaudeBin();
  if (claudeBin === null) throw new UsageError('Claude Code was not found on PATH.');
  const tokens = new KeychainTokenStore();
  const results = await guarded('mac', 'mac', () =>
    runMacProbe({
      session: s,
      claudeBin,
      settings: () => settings,
      gitlab: createGitLabClient({ tokens, logger: log }),
      tokens,
      log,
    }),
  );
  replaceResults(s, ['mac'], results);
  await saveSession(s);
  return printResults(results) ? 0 : 1;
}

async function probeBartleby(args: readonly string[]): Promise<number> {
  const ionTest = parseIonTest(option(args, '--ion-test'));
  const settings = await loadEngineSettings();
  const s = await openSession();
  const log = logger();
  const remote = remoteFor(settings, log);
  const deps: BartlebyProbeDeps = { session: s, remote, settings: () => settings, log };
  await assertEngineIdle(() => call('engine.status', {}));
  await assertBartlebyReady(remote);
  const host = settings.bartleby.ssh_host;
  const handle = s.handles.bartleby;
  const results: CheckResult[] = [];
  const step = async (scope: string, kind: 'ion' | 'orphan' | 'settings'): Promise<void> => {
    results.push(
      ...(await guarded(scope, 'bartleby', async () => {
        const run = await runBartlebyProbe(specFor(kind, handle, s, settings, ionTest), deps);
        return run.results;
      })),
    );
    if (kind !== 'orphan') await remote.removeClone(handle).catch(() => undefined);
  };
  const audit = async (expect: 'clean' | 'worker-processes', id: string): Promise<void> => {
    results.push(...(await guarded(id, 'bartleby', async () => [await runOwnershipAudit(host, expect, id)])));
  };
  await step('bartleby-ion', 'ion');
  await audit('clean', 'audit.after-ion');
  await step('bartleby-orphan', 'orphan');
  await audit('worker-processes', 'audit.orphan');
  await step('bartleby-settings', 'settings');
  await audit('clean', 'audit.after-settings');
  replaceResults(
    s,
    ['bartleby-ion', 'bartleby-orphan', 'bartleby-settings', 'audit.after-ion', 'audit.orphan', 'audit.after-settings'],
    results,
  );
  await saveSession(s);
  return printResults(results) ? 0 : 1;
}

async function probePrepush(): Promise<number> {
  const settings = await loadEngineSettings();
  const s = await openSession();
  const log = logger();
  const remote = remoteFor(settings, log);
  await assertEngineIdle(() => call('engine.status', {}));
  await assertBartlebyReady(remote);
  const tokens = new KeychainTokenStore();
  const gitlab = createGitLabClient({ tokens, logger: log });
  const clones = new CloneManager({
    settings: () => settings,
    tokens,
    root: path.join(workRoot(), 'probes', 'clones'),
    logger: log,
  });
  const deps: BartlebyProbeDeps = { session: s, remote, settings: () => settings, log };
  const results: CheckResult[] = [];
  let files = null as Awaited<ReturnType<typeof runBartlebyProbe>>['files'];
  results.push(
    ...(await guarded('bartleby-prepush', 'bartleby', async () => {
      const run = await runBartlebyProbe(specFor('prepush', s.handles.prepush, s, settings), deps);
      files = run.files;
      return run.results;
    })),
  );
  results.push(
    await runPrePushCheck(files, { session: s, remote, clones, gitlab, api: glabApi(), settings: () => settings, log }),
  );
  results.push(
    ...(await guarded('audit.after-prepush', 'bartleby', async () => [
      await runOwnershipAudit(settings.bartleby.ssh_host, 'clean', 'audit.after-prepush'),
    ])),
  );
  replaceResults(s, ['bartleby-prepush', 'prepush', 'audit.after-prepush'], results);
  await saveSession(s);
  return printResults(results) ? 0 : 1;
}

async function liveVerify(which: string | undefined): Promise<number> {
  const names = ['review', 'comments', 'fix', 'rebase', 'pipeline', 'resume-wait', 'resume-released'];
  if (which === undefined || !names.includes(which)) throw new UsageError(`Choose one of: ${names.join(', ')}.`);
  const settings = await loadEngineSettings();
  const s = await openSession();
  const log = logger();
  if (s.armedAt === null) throw new UsageError('No job was armed in this session; run `live arm <job>` first.');
  const api = glabApi();
  const seed = await readSeedFile();
  const me = await api.get<{ id: number }>('user');
  const remote = remoteFor(settings, log);
  const probeDeps: BartlebyProbeDeps = { session: s, remote, settings: () => settings, log };
  const deps: CheckDeps = {
    api,
    engine: sqliteEngineReader(),
    seed: seed.mrs,
    meId: me.id,
    since: new Date(s.armedAt),
    session: s,
    remote,
    findSession: (id) => findSessionFile(id),
    checkPrepareRefused: () => checkPrepareRefused(newProbeHandle(), probeDeps),
  };
  const checks: Record<string, (d: CheckDeps) => Promise<CheckResult>> = {
    review: verifyReview,
    comments: verifyCommentSorting,
    fix: verifyFix,
    rebase: verifyConflictRebase,
    pipeline: verifyPipeline,
    'resume-wait': verifyResumeWait,
    'resume-released': verifyResumeReleased,
  };
  const result = await (checks[which] as (d: CheckDeps) => Promise<CheckResult>)(deps);
  replaceResults(s, [result.id], [result]);
  await saveSession(s);
  return printResults([result]) ? 0 : 1;
}

async function live(args: readonly string[]): Promise<number> {
  const [sub, arg] = args;
  if (sub === 'verify') return liveVerify(arg);
  const s = await openSession();
  const deps = liveDeps(s);
  await adoptPendingRestore(s, deps);
  switch (sub) {
    case 'scope':
      await scopeToTestProject(s, deps);
      out('The engine now sees only the test project.');
      return 0;
    case 'arm': {
      const key = arg as JobKey;
      if (!ARMABLE_JOBS.includes(key)) throw new UsageError(`Choose a job: ${ARMABLE_JOBS.join(', ')}.`);
      const settings = await loadEngineSettings();
      await assertBartlebyReady(remoteFor(settings, logger()));
      await armJob(s, key, deps);
      out(`${key} is armed. Run \`friday resume\`, wait, then \`friday pause\` and verify.`);
      return 0;
    }
    case 'disarm':
      await disarmAll(s, deps);
      out('The engine is paused and every armed job is restored.');
      return 0;
    case 'restore':
      out((await restoreScope(s, deps)) ? 'The engine settings are restored.' : 'Nothing to restore.');
      return 0;
    case 'status':
      for (const line of describeStatus(s)) out(line);
      return 0;
    default:
      throw new UsageError(sub === undefined ? 'Missing live command' : `Unknown live command: ${sub}`);
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'preflight': {
        const settings = await loadEngineSettings();
        const status = await assertEngineIdle(() => call('engine.status', {}));
        const seed = await assertFixturesSeeded(glabApi());
        await assertBartlebyReady(remoteFor(settings, logger()));
        out(`Engine ${status.state}, ${seed.mrs.length} fixture merge requests open, Bartleby ready.`);
        return 0;
      }
      case 'probe': {
        const [sub, ...more] = rest;
        if (sub === 'setup') return await probeSetup();
        if (sub === 'teardown') return await probeTeardown();
        if (sub === 'mac') return await probeMac();
        if (sub === 'bartleby') return await probeBartleby(more);
        if (sub === 'prepush') return await probePrepush();
        throw new UsageError(sub === undefined ? 'Missing probe command' : `Unknown probe command: ${sub}`);
      }
      case 'live':
        return await live(rest);
      case 'report': {
        await assertNoPendingRestore();
        const s = await openSession();
        const file = await writeReport(s);
        const { verdict, missing } = verdictOf(s);
        out(`Report: ${file}`);
        out(`Verdict: ${verdict}${missing.length > 0 ? `; ${missing.length} required check(s) without a pass` : ''}`);
        return verdict === 'ready' ? 0 : 1;
      }
      default:
        throw new UsageError(command === undefined ? 'Missing command' : `Unknown command: ${command}`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
