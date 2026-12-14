import type { TaskRecord } from '../store/index.js';
import { TaskPromptValuesError } from './errors.js';

export const MAC_REPORTING =
  'How to finish: call Friday\'s `finish_task` tool exactly once. Use status "done-auto" when you settled everything, or "needs feedback" with every open question in the notes. Request outward actions only through Friday\'s action tools. If the run ends without `finish_task`, Friday hands the task to Mike.';

export function encodePromptValues(values: Readonly<Record<string, string>>): string {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(values).sort()) sorted[key] = values[key] as string;
  return JSON.stringify(sorted);
}

export function promptValues(task: TaskRecord): Record<string, string> {
  if (task.job === 'ad-hoc') return { task_prompt: task.prompt };
  let parsed: unknown;
  try {
    parsed = JSON.parse(task.prompt);
  } catch (e) {
    throw new TaskPromptValuesError(`The prompt values of ${task.name} are not JSON: ${(e as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new TaskPromptValuesError(`The prompt values of ${task.name} are not a JSON object.`);
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string')
      throw new TaskPromptValuesError(`The prompt value ${key} of ${task.name} is not a string.`);
    values[key] = value;
  }
  return values;
}
