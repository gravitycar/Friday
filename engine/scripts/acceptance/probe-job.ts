import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { JobFile } from '../../src/jobs/job-file.js';
import { parseJobFile } from '../../src/jobs/job-file.js';

export interface ProbeJob {
  job: JobFile;
  skillMarker: string;
  copyMarker: string;
}

export const PROBE_ENV_LINE_TEMPLATE: readonly string[] = ['/bin/sh', '{{job_dir}}/playbooks/env-keys.sh'];

export const ENV_KEYS_SCRIPT = `#!/bin/sh
env | while IFS= read -r line; do
  case "$line" in
    *=*) ;;
    *) echo "- bad-line"; continue ;;
  esac
  name=\${line%%=*}
  case "$name" in
    ""|*[!A-Za-z0-9_]*) echo "- bad-line"; continue ;;
  esac
  case "$name" in
    CLAUDE_CODE_MESSAGING_TOKEN|CLAUDE_CODE_MESSAGING_SOCKET) echo "$name claude-session-variable"; continue ;;
  esac
  case "$line" in
    *glpat-*|*gldt-*|*glrt-*) echo "$name service-token-value" ;;
    *)
      if printf '%s\\n' "$line" | grep -Eq '(^|[^A-Za-z0-9_-])[a-z]{3}_[a-z]{2}_[A-Za-z0-9_-]{100,}'; then
        echo "$name service-token-value"
      else
        echo "$name -"
      fi
      ;;
  esac
done
`;

const SCHEDULED_FRONT = `---
name: Acceptance probe
enabled: false
mode: dry-run
schedule: "0 7 * * 1"
timezone: America/Los_Angeles
model: sonnet
budget_usd: 1
---
`;

const UNSCHEDULED_FRONT = `---
name: Acceptance probe
mode: dry-run
model: sonnet
budget_usd: 1
---
`;

export async function writeProbeJob(dir: string, key: 'ad-hoc' | 'mr-comments'): Promise<ProbeJob> {
  const skillMarker = randomBytes(6).toString('hex');
  const copyMarker = randomBytes(6).toString('hex');
  const body = key === 'ad-hoc' ? `COPY-${copyMarker}\n{{task_prompt}}\n` : `COPY-${copyMarker}\n`;
  const text = `${key === 'ad-hoc' ? UNSCHEDULED_FRONT : SCHEDULED_FRONT}${body}`;
  await fs.mkdir(path.join(dir, 'skills', 'probe-marker'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(dir, 'playbooks'), { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'job.md');
  await fs.writeFile(file, text, { mode: 0o600 });
  await fs.writeFile(
    path.join(dir, 'skills', 'probe-marker', 'SKILL.md'),
    `---\nname: probe-marker\ndescription: Reports the probe marker when asked\n---\nReply with exactly: SKILL-${skillMarker}\n`,
    { mode: 0o600 },
  );
  await fs.writeFile(path.join(dir, 'playbooks', 'env-keys.sh'), ENV_KEYS_SCRIPT, { mode: 0o600 });
  const loaded = parseJobFile(key, text, { folder: dir, file });
  if (!loaded.ok) {
    throw new Error(`The probe job did not parse: ${loaded.problems.map((p) => p.message).join('; ')}`);
  }
  return { job: loaded.job, skillMarker, copyMarker };
}
