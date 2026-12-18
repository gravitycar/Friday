import type { JobMode } from '../../api/contract.js';
import { modeSuffix, splitModeSuffix } from '../../scheduler/mode-marker.js';
import { shortRef } from '../../store/naming.js';
import type { Store, TaskRecord } from '../../store/index.js';

export const lastReviewedKey = (ref: string): string => ref;
export const resultItemKey = (ref: string): string => `item:${ref}`;
export const APPROVAL_NAME = (ref: string): string => `Ready for your approval: ${shortRef(ref)}`;
export const CHECK_NAME = (ref: string): string => `Check the review of ${shortRef(ref)}`;

export const COMMENTS_MODEL = 'sonnet';
export const COMMENTS_BUDGET_USD = 1;

export interface ResultItem {
  task: TaskRecord;
  headSha: string;
  mode: JobMode;
}

export function resultItemValue(handle: string, head: string, mode: JobMode): string {
  return `${handle} ${head}${modeSuffix(mode)}`;
}

export function openResultItem(store: Store, ref: string): ResultItem | null {
  const task = store.tasks.openFor('reviews', ref);
  if (task === undefined) return null;
  const value = store.handled.get('reviews', resultItemKey(ref))?.value ?? null;
  if (value === null) return null;
  const space = value.indexOf(' ');
  if (space < 0 || value.slice(0, space) !== task.handle) return null;
  const { text, mode } = splitModeSuffix(value.slice(space + 1));
  return { task, headSha: text, mode };
}

export const COMMENTS_SEEN_SUFFIX = '#comments';
export const commentsSeenKey = (ref: string): string => `${ref}${COMMENTS_SEEN_SUFFIX}`;
export const commentWatchKey = (ref: string): string => `watch:${ref}`;

export type WatchState = 'waiting' | 'ready';

export interface CommentWatch {
  state: WatchState;
  headSha: string;
  fingerprint: string;
  mode: JobMode;
}

export function commentWatchValue(state: WatchState, head: string, fingerprint: string, mode: JobMode): string {
  return `${state} ${head} ${fingerprint === '' ? '-' : fingerprint}${modeSuffix(mode)}`;
}

export function readCommentWatch(store: Store, ref: string): CommentWatch | null {
  const value = store.handled.get('reviews', commentWatchKey(ref))?.value ?? null;
  if (value === null) return null;
  const { text, mode } = splitModeSuffix(value);
  const [state, headSha, fingerprint, ...extra] = text.split(' ');
  if ((state !== 'waiting' && state !== 'ready') || !headSha || !fingerprint || extra.length > 0) return null;
  return { state, headSha, fingerprint: fingerprint === '-' ? '' : fingerprint, mode };
}
