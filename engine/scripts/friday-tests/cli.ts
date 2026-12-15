import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineSettings } from '../../src/settings/engine-settings.js';
import { glabApi } from './api.js';
import { checkScenarios } from './check.js';
import { defaultRepoRoot, fixtureRemote } from './config.js';
import { WorkClone } from './git.js';
import { cleanup, describeMr, listFixtureMrs } from './manage.js';
import { preflight, setMergeMethod } from './project.js';
import { DEFAULT_SET, ALL_KEYS, type ScenarioKey, isScenarioKey } from './scenarios.js';
import { seed, syncMain, type SeedDeps } from './seed.js';
import { directorySnapshot, repoSnapshot } from './snapshot.js';

const USAGE = `Usage: npm run fixtures -- <command>
  check                     run every scenario's tests locally
  bootstrap                 set the merge method and push main to the empty project
  seed [key...] [--keep-old]  seed fixture merge requests (default: ${DEFAULT_SET.join(', ')})
  list                      list open fixture merge requests
  cleanup                   delete fixture merge requests and fx/ branches
Scenario keys: ${ALL_KEYS.join(', ')}`;

class UsageError extends Error {}

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

function parseSeedArgs(args: readonly string[]): { keys: ScenarioKey[]; keepOld: boolean } {
  const keys: ScenarioKey[] = [];
  let keepOld = false;
  for (const arg of args) {
    if (arg === '--keep-old') keepOld = true;
    else if (isScenarioKey(arg)) keys.push(arg);
    else throw new UsageError(`Unknown scenario or option: ${arg}`);
  }
  return { keys: keys.length > 0 ? keys : [...DEFAULT_SET], keepOld };
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'check': {
        await checkScenarios(directorySnapshot(path.join(defaultRepoRoot(), 'test-project')), out);
        return 0;
      }
      case 'bootstrap': {
        const api = glabApi();
        const snapshot = repoSnapshot();
        const remote = fixtureRemote();
        await preflight({ api, settings: () => loadEngineSettings(), snapshot, remote });
        await setMergeMethod(api);
        const clone = await WorkClone.open(remote);
        try {
          const sha = await syncMain(clone, snapshot);
          out(sha ? `Pushed main at ${sha}` : 'main already matches test-project/');
        } finally {
          await clone.dispose();
        }
        return 0;
      }
      case 'seed': {
        const { keys, keepOld } = parseSeedArgs(rest);
        out('Pause the Friday engine (friday pause) while seeding, so no job sees a half-seeded MR.');
        const deps: SeedDeps = {
          api: glabApi(),
          remote: fixtureRemote(),
          snapshot: repoSnapshot(),
          settings: () => loadEngineSettings(),
          now: () => new Date(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          log: out,
        };
        await seed(keys, deps, { keepOld });
        return 0;
      }
      case 'list': {
        for (const mr of await listFixtureMrs(glabApi())) out(describeMr(mr));
        return 0;
      }
      case 'cleanup': {
        await cleanup({ api: glabApi(), remote: fixtureRemote(), log: out });
        return 0;
      }
      default:
        throw new UsageError(command === undefined ? 'Missing command' : `Unknown command: ${command}`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
