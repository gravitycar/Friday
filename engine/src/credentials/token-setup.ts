import { GitLabAuthError, GitLabForbiddenError } from '../gitlab/errors.js';
import { GitLabClient } from '../gitlab/client.js';
import { HttpsGitLabTransport } from '../gitlab/transport.js';
import { currentUser, tokenInfo } from '../gitlab/queries.js';
import { HttpsShortcutTransport, ShortcutHttpError } from '../shortcut/client.js';
import { checkTokenFormat, KeychainTokenStore, MemoryTokenStore, type TokenKind, type TokenStore } from './tokens.js';

export interface TokenSetupIo {
  input: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(on: boolean): void };
  output: NodeJS.WritableStream;
}

export interface TokenCheck {
  account: string;
  scopes: string[] | null;
  expiresAt: string | null;
}

export interface TokenSetupDeps {
  store?: TokenStore;
  verify?: (kind: TokenKind, token: string) => Promise<TokenCheck>;
  now?: () => Date;
}

export class TokenRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenRejectedError';
  }
}

const EXPIRY_WARNING_DAYS = 14;

export function readSecretLine(io: TokenSetupIo, prompt: string): Promise<string> {
  const { input, output } = io;
  const finish = (raw: string): string => {
    const value = raw.trim();
    if (value === '') throw new TokenRejectedError('no token was entered');
    return value;
  };
  if (!input.isTTY) {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      input.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
      input.on('error', reject);
      input.on('end', () => {
        try {
          resolve(finish(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
  }
  return new Promise((resolve, reject) => {
    output.write(prompt);
    input.setRawMode?.(true);
    input.resume();
    let value = '';
    const done = (): void => {
      input.setRawMode?.(false);
      input.pause();
      input.removeListener('data', onData);
      output.write('\n');
    };
    const onData = (chunk: Buffer | string): void => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\u0003') {
          done();
          reject(new TokenRejectedError('cancelled'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          done();
          try {
            resolve(finish(value));
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.on('data', onData);
  });
}

export interface VerifyOptions {
  gitlabBaseUrl?: string;
  shortcutBaseUrl?: string;
  fetch?: typeof fetch;
}

export async function verifyToken(kind: TokenKind, token: string, opts: VerifyOptions = {}): Promise<TokenCheck> {
  const tokens = new MemoryTokenStore({ [kind]: token });
  if (kind === 'gitlab') {
    const client = new GitLabClient({
      transport: new HttpsGitLabTransport({ tokens, baseUrl: opts.gitlabBaseUrl, fetch: opts.fetch }),
    });
    let user;
    let info;
    let call = 'GET /user';
    try {
      user = await currentUser(client);
      call = 'GET /personal_access_tokens/self';
      info = await tokenInfo(client);
    } catch (e) {
      if (e instanceof GitLabAuthError) throw new TokenRejectedError(`GitLab refused this token (${call}: 401)`);
      if (e instanceof GitLabForbiddenError) {
        throw new TokenRejectedError(`GitLab refused this token (${call}: ${e.status})`);
      }
      throw e;
    }
    if (!info.active) throw new TokenRejectedError('GitLab says this token is not active');
    if (!info.scopes.includes('api')) {
      throw new TokenRejectedError(`This token lacks the api scope (it has: ${info.scopes.join(', ') || 'none'})`);
    }
    return { account: user.username, scopes: info.scopes, expiresAt: info.expires_at };
  }
  const transport = new HttpsShortcutTransport({ tokens, baseUrl: opts.shortcutBaseUrl, fetch: opts.fetch });
  try {
    const member = (await transport.get('/member')) as { mention_name: string };
    return { account: member.mention_name, scopes: null, expiresAt: null };
  } catch (e) {
    if (e instanceof ShortcutHttpError && e.status === 401) {
      throw new TokenRejectedError('Shortcut refused this token');
    }
    throw e;
  }
}

export async function runTokenSetup(kind: TokenKind, io: TokenSetupIo, deps: TokenSetupDeps = {}): Promise<string> {
  const store = deps.store ?? new KeychainTokenStore();
  const verify = deps.verify ?? ((k: TokenKind, t: string) => verifyToken(k, t));
  const now = deps.now ?? (() => new Date());
  const label = kind === 'gitlab' ? 'GitLab' : 'Shortcut';

  const token = await readSecretLine(io, `${label} token: `);
  try {
    checkTokenFormat(kind, token);
  } catch (e) {
    throw new TokenRejectedError((e as Error).message);
  }
  const check = await verify(kind, token);
  await store.write(kind, token);

  const details: string[] = [];
  if (check.scopes) details.push(`scopes: ${check.scopes.join(', ')}`);
  if (check.expiresAt) details.push(`expires ${check.expiresAt}`);
  const summary = `${label} token for ${check.account} saved to the Keychain${details.length ? ` (${details.join(', ')})` : ''}.`;
  io.output.write(`${summary}\n`);

  if (check.expiresAt) {
    const days = (Date.parse(check.expiresAt) - now().getTime()) / 86_400_000;
    if (days <= EXPIRY_WARNING_DAYS) {
      io.output.write(`Warning: this token expires in ${Math.max(0, Math.ceil(days))} day(s). Make a new one soon.\n`);
    }
  }
  return summary;
}
