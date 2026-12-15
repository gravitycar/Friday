import fs from 'node:fs';
import { runCommand, type ExecResult } from '../exec.js';
import { SHORTCUT_PREFIXED_FORMAT } from './shortcut-shape.js';

export type TokenKind = 'gitlab' | 'shortcut';
export const KEYCHAIN_SERVICE = 'friday-engine';
export const SECURITY_BIN = '/usr/bin/security';

const GITLAB_FORMAT = /^glpat-[A-Za-z0-9._-]{20,200}$/;
const SHORTCUT_UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEYCHAIN_NOT_FOUND = 44;

export class TokenMissingError extends Error {
  constructor(readonly kind: TokenKind) {
    super(`No ${kind} token in the Keychain. Run: friday token setup ${kind}`);
    this.name = 'TokenMissingError';
  }
}

export class InvalidTokenFormatError extends Error {
  constructor(
    readonly kind: TokenKind,
    reason: string,
  ) {
    super(`The ${kind} token is not in the expected format: ${reason}`);
    this.name = 'InvalidTokenFormatError';
  }
}

export class KeychainError extends Error {
  constructor(
    readonly op: 'read' | 'write',
    readonly code: number,
    detail: string,
  ) {
    super(`Keychain ${op} failed with exit code ${code}: ${detail}`.slice(0, 1000));
    this.name = 'KeychainError';
  }
}

export function checkTokenFormat(kind: TokenKind, token: string): void {
  if (kind === 'gitlab') {
    if (!GITLAB_FORMAT.test(token)) {
      throw new InvalidTokenFormatError(
        kind,
        'expected glpat- followed by 20 to 200 letters, digits, dots, dashes or underscores',
      );
    }
    return;
  }
  if (!SHORTCUT_UUID_FORMAT.test(token) && !SHORTCUT_PREFIXED_FORMAT.test(token)) {
    throw new InvalidTokenFormatError(
      kind,
      'expected a UUID, or three lowercase letters, an underscore, two lowercase letters, an underscore, then 100 to 300 letters, digits, dashes or underscores',
    );
  }
}

export function maskToken(token: string): string {
  const prefix = token.startsWith('glpat-') ? 'glpat-' : '';
  return `${prefix}…${token.slice(-4)}`;
}

export interface TokenStore {
  read(kind: TokenKind): Promise<string>;
  write(kind: TokenKind, token: string): Promise<void>;
}

export interface KeychainTokenStoreOptions {
  keychain?: string;
  run?: typeof runCommand;
}

export class KeychainTokenStore implements TokenStore {
  private readonly keychain: string | undefined;
  private readonly run: typeof runCommand;

  constructor(opts: KeychainTokenStoreOptions = {}) {
    if (opts.keychain !== undefined && /["\n\r]/.test(opts.keychain)) {
      throw new Error('The keychain path must not contain a quote or a line break');
    }
    if (opts.keychain !== undefined && !fs.existsSync(opts.keychain)) {
      throw new Error(`The keychain ${opts.keychain} does not exist`);
    }
    this.keychain = opts.keychain;
    this.run = opts.run ?? runCommand;
  }

  async read(kind: TokenKind): Promise<string> {
    const args = [
      'find-generic-password',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      kind,
      '-w',
      ...(this.keychain ? [this.keychain] : []),
    ];
    const result: ExecResult = await this.run(SECURITY_BIN, args, { timeoutMs: 10_000 });
    if (result.code === 0 && !result.timedOut) {
      const token = result.stdout.trim();
      checkTokenFormat(kind, token);
      return token;
    }
    if (result.code === KEYCHAIN_NOT_FOUND) throw new TokenMissingError(kind);
    throw new KeychainError('read', result.code, result.stderr.trim() || (result.timedOut ? 'timed out' : ''));
  }

  async write(kind: TokenKind, token: string): Promise<void> {
    checkTokenFormat(kind, token);
    const keychain = this.keychain ? ` "${this.keychain}"` : '';
    const input = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${kind} -l "Friday ${kind} token" -w ${token}${keychain}\n`;
    const result = await this.run(SECURITY_BIN, ['-i'], { input, timeoutMs: 10_000 });
    if (result.code !== 0 || result.timedOut) {
      throw new KeychainError('write', result.code, result.stderr.trim() || (result.timedOut ? 'timed out' : ''));
    }
  }
}

export class MemoryTokenStore implements TokenStore {
  private readonly tokens = new Map<TokenKind, string>();

  constructor(initial: Partial<Record<TokenKind, string>> = {}) {
    for (const [kind, token] of Object.entries(initial)) {
      if (token !== undefined) this.tokens.set(kind as TokenKind, token);
    }
  }

  read(kind: TokenKind): Promise<string> {
    const token = this.tokens.get(kind);
    return token === undefined ? Promise.reject(new TokenMissingError(kind)) : Promise.resolve(token);
  }

  write(kind: TokenKind, token: string): Promise<void> {
    this.tokens.set(kind, token);
    return Promise.resolve();
  }
}
