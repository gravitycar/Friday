import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appSupportDir } from '../../src/paths.js';

export const FIXTURE_PROJECT = 'mike.andersen/friday-tests';
export const FIXTURE_LABEL = 'friday-fixture';
export const BRANCH_PREFIX = 'fx/';
export const DEFAULT_REMOTE = 'git@gitlab.com:mike.andersen/friday-tests.git';
export const MAIN_BRANCH = 'main';

export function fixtureRemote(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['FRIDAY_TESTS_REMOTE'];
  return override !== undefined && override !== '' ? override : DEFAULT_REMOTE;
}

export const projectPath = (): string => `projects/${encodeURIComponent(FIXTURE_PROJECT)}`;

export function mrRef(iid: number): string {
  return `${FIXTURE_PROJECT}!${iid}`;
}

export function lastSeedPath(): string {
  return path.join(appSupportDir(), 'fixtures', 'last-seed.json');
}

export function defaultRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
}
