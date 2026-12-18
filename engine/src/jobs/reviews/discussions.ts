import { GENERATED_NOTE_LINE } from '../../actions/generated-note.js';
import type { GitLabReader } from '../../gitlab/client.js';
import { discussions } from '../../gitlab/queries.js';
import type { Discussion } from '../../gitlab/types.js';

export function discussionsFingerprint(all: readonly Discussion[]): string {
  const notes = all
    .flatMap((d) => d.notes)
    .filter((n) => !n.system && n.body.trimStart().split(/\r?\n/, 1)[0]?.trim() !== GENERATED_NOTE_LINE);
  if (notes.length === 0) return '0';
  let newestId = 0;
  let newestAt = 0;
  for (const n of notes) {
    newestId = Math.max(newestId, n.id);
    const at = Date.parse(n.updated_at);
    newestAt = Math.max(newestAt, Number.isNaN(at) ? 0 : at);
  }
  return `${notes.length}.${newestId}.${newestAt}`;
}

export async function fetchDiscussionsFingerprint(gl: GitLabReader, project: string, iid: number): Promise<string> {
  return discussionsFingerprint(await discussions(gl, project, iid));
}
