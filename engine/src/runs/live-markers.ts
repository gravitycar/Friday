import { commentsSeenKey } from '../jobs/reviews/markers.js';
import { threadMarkerKey } from '../jobs/mr-comments/threads.js';
import type { JobFile } from '../jobs/job-file.js';
import { modeSuffix } from '../scheduler/mode-marker.js';
import { markSeenLive } from '../scheduler/findings.js';
import type { Store, TaskRecord } from '../store/index.js';
import { promptValues } from './prompt.js';

export function upgradeMarkersForLiveStart(store: Store, job: JobFile, task: TaskRecord): void {
  if (job.settings.mode !== 'live' || task.parent_handle !== null) return;
  markSeenLive(store, task.job, task.ref);
  if (task.job === 'reviews') markSeenLive(store, task.job, commentsSeenKey(task.ref));
  if (task.job !== 'mr-comments') return;
  const ids = (promptValues(task)['thread_ids'] ?? '').split(',').filter((t) => t !== '');
  for (const thread of ids) {
    const key = threadMarkerKey(task.ref, thread);
    const value = store.handled.get('mr-comments', key)?.value ?? null;
    const parts = value?.split(' ') ?? [];
    if (value !== null && parts[1] === task.handle && parts[2] !== modeSuffix('live').trim()) {
      store.handled.mark('mr-comments', key, `${parts[0] ?? ''} ${task.handle}${modeSuffix('live')}`);
    }
  }
}
