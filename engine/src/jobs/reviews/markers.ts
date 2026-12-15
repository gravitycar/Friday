import { shortRef } from '../../store/naming.js';
import type { Store, TaskRecord } from '../../store/index.js';

export const lastReviewedKey = (ref: string): string => ref;
export const resultItemKey = (ref: string): string => `item:${ref}`;
export const APPROVAL_NAME = (ref: string): string => `Ready for your approval: ${shortRef(ref)}`;
export const CHECK_NAME = (ref: string): string => `Check the review of ${shortRef(ref)}`;

export interface ResultItem {
  task: TaskRecord;
  headSha: string;
}

export function openResultItem(store: Store, ref: string): ResultItem | null {
  const task = store.tasks.openFor('reviews', ref);
  if (task === undefined) return null;
  const value = store.handled.get('reviews', resultItemKey(ref))?.value ?? null;
  if (value === null) return null;
  const space = value.indexOf(' ');
  if (space < 0 || value.slice(0, space) !== task.handle) return null;
  return { task, headSha: value.slice(space + 1) };
}
