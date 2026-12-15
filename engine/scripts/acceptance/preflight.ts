import fs from 'node:fs/promises';
import type { EngineStatus } from '../../src/api/contract.js';
import { BartlebyRunnerError } from '../../src/bartleby/errors.js';
import type { BartlebyRemoteApi } from '../../src/bartleby/remote.js';
import { projectPath } from '../friday-tests/config.js';
import type { FixtureApi } from '../friday-tests/api.js';
import { lastSeedPath } from '../friday-tests/config.js';
import type { SeededMr } from '../friday-tests/seed.js';

export class PreflightFailedError extends Error {}

export async function assertEngineIdle(call: () => Promise<EngineStatus>): Promise<EngineStatus> {
  const status = await call();
  const busy = status.running.mac + status.running.bartleby;
  if ((status.state !== 'paused' && status.state !== 'stopped') || busy > 0) {
    throw new PreflightFailedError('Pause the engine (friday pause) and wait until no agent runs.');
  }
  return status;
}

export interface SeedFile {
  stamp: string;
  mrs: SeededMr[];
}

export async function readSeedFile(): Promise<SeedFile> {
  let text: string;
  try {
    text = await fs.readFile(lastSeedPath(), 'utf8');
  } catch {
    throw new PreflightFailedError('No fixtures are seeded; run `npm run fixtures -- seed` first.');
  }
  return JSON.parse(text) as SeedFile;
}

export async function assertFixturesSeeded(api: FixtureApi): Promise<SeedFile> {
  const seed = await readSeedFile();
  const problems: string[] = [];
  for (const mr of seed.mrs) {
    const found = await api.get<{ state: string }>(`${projectPath()}/merge_requests/${mr.iid}`);
    if (found.state !== 'opened') problems.push(`${mr.ref} (${mr.scenario}) is ${found.state}`);
  }
  if (problems.length > 0) {
    throw new PreflightFailedError(
      `Fixture merge requests are not open: ${problems.join('; ')}. Run cleanup and seed again.`,
    );
  }
  return seed;
}

export async function assertBartlebyReady(remote: BartlebyRemoteApi): Promise<void> {
  let answer: Awaited<ReturnType<BartlebyRemoteApi['ping']>>;
  try {
    answer = await remote.ping();
  } catch (e) {
    if (e instanceof BartlebyRunnerError && (e.code === 127 || /No such file/i.test(e.stderrTail))) {
      throw new PreflightFailedError('The Bartleby runner is not installed. Run bartleby/provision.sh.');
    }
    throw e;
  }
  if (!answer.node) throw new PreflightFailedError('Bartleby has no node toolchain; run bartleby/provision.sh.');
  const sessions = await remote.resumeSessions();
  if (sessions.length > 0) {
    throw new PreflightFailedError(
      `Close the Bartleby Resume session for ${sessions.join(', ')} first. While one is open, Friday holds Bartleby runs and the ownership audit fails.`,
    );
  }
}
