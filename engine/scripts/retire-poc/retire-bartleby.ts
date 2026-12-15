import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BARTLEBY_LAYOUT,
  OWNERSHIP_AUDIT,
  POC_BIN_FILES,
  POC_LEFTOVERS,
  WORKER_POC_LEFTOVERS,
} from '../../src/bartleby/layout.js';
import type { AuditJson, Finding } from '../../src/bartleby/ownership-audit.js';
import { SSH_OPTS } from '../../src/bartleby/remote.js';
import { assertEngineIdle } from '../acceptance/preflight.js';
import { loadState, saveState, type RetireDeps } from './deps.js';
import { RetireRefusedError } from './retire-mac.js';

export type RetireAs = 'root' | 'worker' | 'owner';

const REMOTE_DIR = '.friday-retire';
const REMOTE_SCRIPT = 'retire-poc-remote.sh';
const REMOTE_LIST = 'retire-list.txt';
const SAFE_WORD = /^[A-Za-z0-9_./:=@+-]+$/;
const HOST_RE = /^[A-Za-z0-9._-]+$/;
const ENGINE_TIMEOUT_MS = 2_000;
const REMOTE_TIMEOUT_MS = 300_000;

export function retireList(): { as: RetireAs; path: string }[] {
  const mirrorsAndMaps = POC_LEFTOVERS.filter((p) => !p.startsWith(`${BARTLEBY_LAYOUT.work}/`));
  const workClones = POC_LEFTOVERS.filter((p) => p.startsWith(`${BARTLEBY_LAYOUT.work}/`));
  return [
    ...mirrorsAndMaps.map((p) => ({ as: 'root' as const, path: p })),
    ...[...workClones, ...WORKER_POC_LEFTOVERS].map((p) => ({ as: 'worker' as const, path: p })),
    ...POC_BIN_FILES.map((f) => ({ as: 'owner' as const, path: path.posix.join(BARTLEBY_LAYOUT.bin, f) })),
  ];
}

function checkWords(words: readonly string[]): void {
  for (const w of words) {
    if (!SAFE_WORD.test(w)) throw new Error(`"${w}" is not safe to send to Bartleby.`);
  }
}

async function ssh(d: RetireDeps, host: string, words: string[], timeoutMs = 120_000) {
  checkWords(words);
  return d.run('ssh', [...SSH_OPTS, host, ...words], { timeoutMs });
}

export function judgeRetirementAudit(
  code: number,
  stdout: string,
  stderr: string,
): { pass: boolean; findings: Finding[]; why: string } {
  if (code === 2 || code === 255 || code === 127) {
    return { pass: false, findings: [], why: `the audit could not run (exit ${code}): ${stderr.trim().slice(0, 300)}` };
  }
  let body: AuditJson;
  try {
    body = JSON.parse(stdout) as AuditJson;
  } catch {
    return { pass: false, findings: [], why: `the audit printed something unreadable (exit ${code})` };
  }
  const left = body.findings.filter((f) => f.rule === 'poc-leftover');
  if (code === 0 && left.length === 0) return { pass: true, findings: body.findings, why: 'no findings' };
  return {
    pass: false,
    findings: body.findings,
    why: `findings: ${body.findings.map((f) => `${f.severity} ${f.rule}${f.path ? ` ${f.path}` : ''}`).join('; ') || `exit ${code}`}`,
  };
}

export async function bartlebyAudit(
  d: RetireDeps,
): Promise<{ code: number; findings: Finding[]; pass: boolean; why: string }> {
  const host = await d.sshHost();
  if (!HOST_RE.test(host)) throw new Error(`"${host}" is not a usable Bartleby host name.`);
  const r = await ssh(d, host, ['bash', OWNERSHIP_AUDIT, '--expect-idle', '--json']);
  const verdict = r.timedOut
    ? { pass: false, findings: [], why: 'the audit timed out' }
    : judgeRetirementAudit(r.code, r.stdout, r.stderr);
  return { code: r.code, ...verdict };
}

export async function retireBartleby(d: RetireDeps, opts: { yes: boolean; scriptPath?: string }): Promise<void> {
  try {
    await assertEngineIdle(() => d.call('engine.status', {}, { timeoutMs: ENGINE_TIMEOUT_MS }));
  } catch (e) {
    throw new RetireRefusedError(e instanceof Error ? e.message : String(e));
  }
  const list = retireList();
  if (!opts.yes) {
    d.out('Bartleby plan:');
    list.forEach((e, i) => d.out(`  ${i + 1}. remove ${e.path} (as ${e.as})`));
    d.out('Nothing was changed. Run again with --yes to do this.');
    return;
  }
  const host = await d.sshHost();
  if (!HOST_RE.test(host)) throw new Error(`"${host}" is not a usable Bartleby host name.`);
  const script = opts.scriptPath ?? path.join(d.service().repoRoot, 'bartleby', REMOTE_SCRIPT);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-retire-'));
  const listFile = path.join(tmp, REMOTE_LIST);
  try {
    await fs.writeFile(listFile, `${list.map((e) => `${e.as} ${e.path}`).join('\n')}\n`, { mode: 0o600 });
    const made = await ssh(d, host, ['mkdir', '-p', '-m', '700', REMOTE_DIR]);
    if (made.code !== 0) throw new Error(`Could not create ${REMOTE_DIR} on Bartleby: ${made.stderr.trim()}`);
    const sent = await d.run(
      'scp',
      ['-q', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', script, listFile, `${host}:${REMOTE_DIR}/`],
      { timeoutMs: 60_000 },
    );
    if (sent.code !== 0) throw new Error(`scp to Bartleby exited ${sent.code}: ${sent.stderr.trim()}`);
    const ran = await ssh(
      d,
      host,
      ['bash', `${REMOTE_DIR}/${REMOTE_SCRIPT}`, `${REMOTE_DIR}/${REMOTE_LIST}`],
      REMOTE_TIMEOUT_MS,
    );
    await ssh(d, host, ['rm', '-rf', REMOTE_DIR]);
    ran.stdout
      .split('\n')
      .filter((l) => l !== '')
      .forEach((l) => d.out(l));
    if (ran.code !== 0) throw new Error(`The Bartleby retirement script exited ${ran.code}: ${ran.stderr.trim()}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  const audit = await bartlebyAudit(d);
  d.out(audit.pass ? 'Bartleby audit: clean.' : `Bartleby audit: ${audit.why}`);
  if (!audit.pass) throw new Error(`The Bartleby audit is not clean: ${audit.why}`);
  const state = await loadState();
  if (state !== null) {
    state.steps.bartleby = d.now().toISOString();
    await saveState(state);
  }
}
