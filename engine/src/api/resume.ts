import type { Host, ResumeCommand } from './contract.js';
import type { RunRecord } from '../store/index.js';
import { ApiRefusal } from './errors.js';

export interface BartlebyResumeTarget {
  sshHost: string;
  user: string;
}

export const DEFAULT_BARTLEBY_TARGET: BartlebyResumeTarget = { sshHost: 'bartleby.local', user: 'quickwin' };
export const SESSION_ID_RE = /^[0-9A-Za-z-]{8,64}$/;
export const RESUME_MARKER_ENV = 'FRIDAY_RESUME';

const HANDLE_RE = /^tk_[a-z2-7]{16}$/;
const TARGET_RE = /^[A-Za-z0-9._-]+$/;

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function corrupt(message: string): ApiRefusal {
  return new ApiRefusal('engine_error', message);
}

export function buildResumeCommand(
  run: Pick<RunRecord, 'host' | 'folder' | 'session_id'>,
  handle: string,
  bartleby: BartlebyResumeTarget,
): ResumeCommand {
  const session = run.session_id;
  if (session === null || !SESSION_ID_RE.test(session)) {
    throw corrupt('The run record has no usable session, so it cannot be resumed.');
  }
  if (!run.folder.startsWith('/') || /[\n\r\0]/.test(run.folder)) {
    throw corrupt("The run record's folder is not a usable path, so it cannot be resumed.");
  }
  const local = `cd ${shellQuote(run.folder)} && claude --resume ${shellQuote(session)}`;
  const host: Host = run.host;
  if (host === 'mac') return { host: 'mac', command: local };
  if (!HANDLE_RE.test(handle)) throw corrupt('The task handle is not usable, so the session cannot be resumed.');
  if (!TARGET_RE.test(bartleby.sshHost) || !TARGET_RE.test(bartleby.user)) {
    throw corrupt('The Bartleby host or user is not usable, so the session cannot be resumed.');
  }
  const held = `cd ${shellQuote(run.folder)} && ${RESUME_MARKER_ENV}=${shellQuote(handle)} exec claude --resume ${shellQuote(session)}`;
  const remote = `sudo -u ${bartleby.user} -H bash -lc ${shellQuote(held)}`;
  return { host: 'bartleby', command: `ssh -t ${bartleby.sshHost} ${shellQuote(remote)}` };
}
