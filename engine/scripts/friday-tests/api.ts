import { CommandFailedError, runCommandOk } from '../../src/exec.js';
import { projectPath } from './config.js';

export interface FixtureApi {
  get<T>(path: string): Promise<T>;
  getAll<T>(path: string): Promise<T[]>;
  send<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: object): Promise<T | null>;
}

export class FixtureApiError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(`${method} ${path}: ${detail}`.slice(0, 2000));
    this.name = 'FixtureApiError';
  }
}

const PAGE_SIZE = 100;
const TOKEN_ENV_KEY = /token/i;
const UNSAFE_PATH_PART = /%(?:2e|2f|5c|25|00)|\\|;|\.\.|\/\.(?:\/|$|\?)|\/\//i;

function glabEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (TOKEN_ENV_KEY.test(key)) delete env[key];
  return env;
}

export function assertFixturePath(method: string, apiPath: string): void {
  const base = projectPath();
  const rest = apiPath.startsWith(base) ? apiPath.slice(base.length) : undefined;
  const inProject = rest !== undefined && (rest === '' || rest.startsWith('/') || rest.startsWith('?'));
  const safe = rest !== undefined && !UNSAFE_PATH_PART.test(rest);
  if (apiPath !== 'user' && !(inProject && safe)) {
    throw new FixtureApiError(method, apiPath, 'fixture tool only talks to mike.andersen/friday-tests');
  }
}

export function glabApi(run: typeof runCommandOk = runCommandOk): FixtureApi {
  const call = async (method: string, apiPath: string, body?: object): Promise<unknown> => {
    assertFixturePath(method, apiPath);
    const args =
      method === 'GET'
        ? ['api', '--hostname', 'gitlab.com', apiPath]
        : [
            'api',
            '--hostname',
            'gitlab.com',
            '-X',
            method,
            apiPath,
            '-H',
            'Content-Type: application/json',
            '--input',
            '-',
          ];
    let out: string;
    try {
      out = await run('glab', args, {
        env: glabEnv(),
        timeoutMs: 60_000,
        ...(method === 'GET' ? {} : { input: JSON.stringify(body ?? {}) }),
      });
    } catch (e) {
      if (e instanceof CommandFailedError) {
        throw new FixtureApiError(method, apiPath, e.result.stderr.trim() || e.result.stdout.trim() || e.message);
      }
      throw e;
    }
    if (out.trim() === '') return null;
    try {
      return JSON.parse(out) as unknown;
    } catch {
      throw new FixtureApiError(method, apiPath, 'glab did not return JSON');
    }
  };

  return {
    async get<T>(apiPath: string): Promise<T> {
      const value = await call('GET', apiPath);
      if (value === null) throw new FixtureApiError('GET', apiPath, 'empty reply');
      return value as T;
    },
    async getAll<T>(apiPath: string): Promise<T[]> {
      const all: T[] = [];
      for (let page = 1; ; page += 1) {
        const sep = apiPath.includes('?') ? '&' : '?';
        const value = await call('GET', `${apiPath}${sep}per_page=${PAGE_SIZE}&page=${page}`);
        if (!Array.isArray(value)) throw new FixtureApiError('GET', apiPath, 'expected a list');
        all.push(...(value as T[]));
        if (value.length < PAGE_SIZE) return all;
      }
    },
    async send<T>(method: 'POST' | 'PUT' | 'DELETE', apiPath: string, body?: object): Promise<T | null> {
      return (await call(method, apiPath, body)) as T | null;
    },
  };
}
