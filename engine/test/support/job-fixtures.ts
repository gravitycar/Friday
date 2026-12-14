import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const REVIEWS_JOB_MD = `---
# Reviews: reads new merge requests and posts a review.
name: Reviews
enabled: true
mode: dry-run
schedule: "*/30 7-17 * * 1-5" # weekdays
timezone: 'America/Los_Angeles'
model: opus # best for review
budget_usd: 5
options: {review_effort: high}
---
Review {{mr_url}}.

The head commit is {{head_sha}}; the last review covered {{last_reviewed_sha}}.
Task: {{task_name}} ({{ mode }}).
`;

export async function makeCheckout(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-checkout-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  return root;
}
