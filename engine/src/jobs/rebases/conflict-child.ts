import { encodePromptValues, promptValues } from '../../runs/prompt.js';
import type { Store, TaskRecord } from '../../store/index.js';

export const CONFLICT_LABEL = 'Resolve conflict';

export function createConflictChild(store: Store, parent: TaskRecord, lastSeen: string, note: string): TaskRecord {
  const v = promptValues(parent);
  const child = store.tasks.create({
    job: 'rebases',
    ref: parent.ref,
    label: CONFLICT_LABEL,
    subject: `onto ${v['target_branch'] ?? 'the target branch'}`,
    parent: parent.handle,
    description: `Rebase ${v['source_branch'] ?? 'the branch'} onto ${v['target_branch'] ?? 'the target branch'} on Bartleby, resolve the conflict, run the tests, and hand back the branch.`,
    prompt: encodePromptValues({ ...v, last_seen_sha: lastSeen }),
    created_by: 'job',
    run_host: 'bartleby',
  });
  store.tasks.close(parent.handle, 'done-auto', { note, whenChildrenOpen: 'wait' });
  return child;
}
