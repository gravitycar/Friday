import { GENERATED_NOTE_LINE } from '../../actions/generated-note.js';
import type { Discussion, GitLabUser, Note } from '../../gitlab/types.js';
import type { RepoConfig } from '../../settings/engine-settings.js';

export type NoteKind = 'reviewer' | 'friday' | 'mike';
export const FRIDAY_TEST_PREFIX = '[friday-test]';
export const MAX_THREADS_PER_TASK = 30;
export const MAX_NOTE_CHARS = 4_000;
const LINE_BREAK = /\r\n|[\r\n\u0085\u2028\u2029]/;
const NOTE_CUT = ' | [cut: the rest of this note is on GitLab]';

export interface WaitingThread {
  thread: string;
  waitingNote: Note;
  notes: readonly Note[];
  file: string | null;
  line: number | null;
}

export function classifyNote(n: Note, me: GitLabUser, repo: RepoConfig): NoteKind {
  if (n.author.id !== me.id) return 'reviewer';
  const first = n.body.split('\n', 1)[0] ?? '';
  if (first.trim() === GENERATED_NOTE_LINE) return 'friday';
  if (repo.test_only && n.body.trimStart().startsWith(FRIDAY_TEST_PREFIX)) return 'reviewer';
  return 'mike';
}

export function waitingThread(d: Discussion, me: GitLabUser, repo: RepoConfig): WaitingThread | null {
  if (d.individual_note) return null;
  const notes = d.notes.filter((n) => !n.system);
  if (notes.length === 0) return null;
  if (!notes.some((n) => n.resolvable && n.resolved !== true)) return null;
  let waitingNote: Note | null = null;
  let newestFriday = -1;
  for (const n of notes) {
    const kind = classifyNote(n, me, repo);
    if (kind === 'reviewer' && (waitingNote === null || n.id > waitingNote.id)) waitingNote = n;
    if (kind === 'friday' && n.id > newestFriday) newestFriday = n.id;
  }
  if (waitingNote === null || newestFriday > waitingNote.id) return null;
  const newest = notes.reduce((a, b) => (b.id > a.id ? b : a));
  if (classifyNote(newest, me, repo) === 'mike') return null;
  const first = notes[0] as Note;
  const position = first.position ?? null;
  return {
    thread: d.id,
    waitingNote,
    notes,
    file: position?.new_path ?? position?.old_path ?? null,
    line: position?.new_line ?? position?.old_line ?? null,
  };
}

function quoted(body: string): string {
  const lines = body.split(LINE_BREAK).map((l) => `    | ${l}`);
  return lines.join('\n');
}

function cutBody(body: string): string {
  const chars = Array.from(body);
  if (chars.length <= MAX_NOTE_CHARS) return quoted(body);
  return `${quoted(chars.slice(0, MAX_NOTE_CHARS).join(''))}\n   ${NOTE_CUT}`;
}

function who(n: Note, kind: NoteKind): string {
  if (kind === 'reviewer') return `${n.author.username}, reviewer`;
  return kind === 'friday' ? 'Friday' : 'Mike';
}

export function formatThreads(ts: readonly WaitingThread[], me: GitLabUser, repo: RepoConfig): string {
  return ts
    .map((t) => {
      const where =
        t.file === null ? 'on the merge request' : `on ${t.file}${t.line === null ? '' : ` line ${t.line}`}`;
      const head = `Thread ${t.thread} (${where})`;
      const body = t.notes
        .map((n) => `  [note ${n.id}] ${who(n, classifyNote(n, me, repo))}, ${n.created_at}:\n${cutBody(n.body)}`)
        .join('\n');
      return `${head}\n${body}`;
    })
    .join('\n\n');
}

export const threadMarkerKey = (ref: string, thread: string): string => `thread:${ref}:${thread}`;
