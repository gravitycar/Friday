export const RUNNER_PROTOCOL = 1;
export const RUN_KEY_RE = /^tk_[A-Za-z0-9_-]{1,64}-\d{14}-[0-9a-f]{4}$/;
export const HANDLE_RE = /^tk_[A-Za-z0-9_-]{1,64}$/;
export const OUTBOX_PATH = '.friday/outbox.json';
export const BUNDLE_PATH = '.friday/handback.bundle';
export const OUTBOX_MAX_BYTES = 1 << 20;
export const BUNDLE_MAX_BYTES = 512 << 20;
export const RUNNER_EXIT = {
  usage: 64,
  badConfig: 65,
  cloneFailed: 73,
  branchMissing: 74,
  sweepFailed: 75,
  resumeOpen: 76,
  tokenMissing: 77,
  notFound: 78,
} as const;
export const RESUME_MARKER = 'FRIDAY_RESUME';

export interface RunnerConfig {
  protocol: 1;
  runKey: string;
  handle: string;
  workDir: string;
  tmpDir: string;
  clone: { url: string; branch: string } | null;
  ionEnv: boolean;
  argv: string[];
  env: Record<string, string>;
}

export interface RemoteFileInfo {
  kind: 'file' | 'symlink' | 'other';
  size: number;
}

export interface HandbackFiles {
  outbox: RemoteFileInfo | null;
  bundle: RemoteFileInfo | null;
}

export interface OutboxFile {
  version: 1;
  actions: Record<string, unknown>[];
  finish?: { status: 'done-auto' | 'needs feedback'; notes: string };
}

export function handleOfRunKey(runKey: string): string {
  return runKey.replace(/-\d{14}-[0-9a-f]{4}$/, '');
}
