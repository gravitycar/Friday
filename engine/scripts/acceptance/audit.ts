import { SSH_OPTS } from '../../src/bartleby/remote.js';
import { OWNERSHIP_AUDIT } from '../../src/bartleby/layout.js';
import type { AuditJson } from '../../src/bartleby/ownership-audit.js';
import { runCommand } from '../../src/exec.js';
import type { CheckResult } from './report.js';

export function judgeAudit(
  code: number,
  stdout: string,
  stderr: string,
  expect: 'clean' | 'worker-processes',
): { pass: boolean; why: string } {
  if (code === 2 || code === 255 || code === 127) {
    return { pass: false, why: `the audit could not run (exit ${code}): ${stderr.trim().slice(0, 300)}` };
  }
  let body: AuditJson;
  try {
    body = JSON.parse(stdout) as AuditJson;
  } catch {
    return { pass: false, why: `the audit printed something unreadable (exit ${code})` };
  }
  if (expect === 'clean') {
    const failed = body.findings.filter((f) => f.severity === 'fail');
    const warned = body.findings.filter((f) => f.severity === 'warn');
    const warnText = warned.map((f) => `${f.rule}${f.path ? ` ${f.path}` : ''}`).join('; ');
    if (code === 0 && failed.length === 0) {
      return { pass: true, why: warned.length === 0 ? 'no findings' : `no fail findings; warnings: ${warnText}` };
    }
    return {
      pass: false,
      why: `findings: ${failed.map((f) => `fail ${f.rule}${f.path ? ` ${f.path}` : ''}`).join('; ') || `exit ${code}`}`,
    };
  }
  const fails = body.findings.filter((f) => f.severity === 'fail');
  if (code === 1 && fails.length > 0 && fails.every((f) => f.rule === 'worker-processes')) {
    return { pass: true, why: 'the audit sees the leftover worker process' };
  }
  return {
    pass: false,
    why: `expected only worker-processes failures, got exit ${code} with ${fails.map((f) => f.rule).join(', ') || 'none'}`,
  };
}

export async function runOwnershipAudit(
  host: string,
  expect: 'clean' | 'worker-processes',
  id: string,
): Promise<CheckResult> {
  const res = await runCommand('ssh', [...SSH_OPTS, host, 'bash', OWNERSHIP_AUDIT, '--expect-idle', '--json'], {
    timeoutMs: 120_000,
  });
  const verdict = res.timedOut
    ? { pass: false, why: 'the audit timed out' }
    : judgeAudit(res.code, res.stdout, res.stderr, expect);
  return { id, covers: ['03 AT-8'], host: 'bartleby', status: verdict.pass ? 'pass' : 'fail', why: verdict.why };
}
