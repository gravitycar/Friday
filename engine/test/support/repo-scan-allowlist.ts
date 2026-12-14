import type { AllowEntry } from './repo-scan.js';

export const SCAN_ALLOWLIST: readonly AllowEntry[] = [
  {
    path: 'engine/src/gitlab/write-guard.ts',
    rules: ['gitlab-merge'],
    reason: 'Lists the auto-merge request keys that the client refuses.',
  },
  {
    path: 'engine/test/gitlab-write-guard.test.ts',
    rules: ['gitlab-merge', 'gitlab-approve', 'gitlab-close'],
    reason: 'Checks that merge, approve and close requests are refused.',
  },
];
