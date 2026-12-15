import { OUTBOX_MAX_BYTES, type OutboxFile } from '../bartleby/protocol.js';

export const MAX_OUTBOX_ACTIONS = 50;
export const MAX_FINISH_NOTES = 32_000;

export class OutboxError extends Error {
  constructor(readonly problem: string) {
    super(problem);
    this.name = 'OutboxError';
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseFinish(value: unknown): NonNullable<OutboxFile['finish']> {
  if (!isPlainObject(value)) throw new OutboxError('"finish" must be an object');
  for (const key of Object.keys(value)) {
    if (key !== 'status' && key !== 'notes') throw new OutboxError(`"finish" has an unknown key "${key}"`);
  }
  const status = value['status'];
  if (status !== 'done-auto' && status !== 'needs feedback') {
    throw new OutboxError('"finish.status" must be "done-auto" or "needs feedback"');
  }
  const notes = value['notes'];
  if (typeof notes !== 'string') throw new OutboxError('"finish.notes" must be a string');
  if (notes.length > MAX_FINISH_NOTES) {
    throw new OutboxError(`"finish.notes" is longer than ${MAX_FINISH_NOTES} characters`);
  }
  if (status === 'needs feedback' && notes.trim() === '') {
    throw new OutboxError('"finish.notes" must say what needs feedback');
  }
  return { status, notes };
}

export function parseOutbox(text: string): OutboxFile {
  if (Buffer.byteLength(text, 'utf8') > OUTBOX_MAX_BYTES) {
    throw new OutboxError(`is larger than ${OUTBOX_MAX_BYTES} bytes`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new OutboxError(`is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(value)) throw new OutboxError('must be a JSON object');
  for (const key of Object.keys(value)) {
    if (key !== 'version' && key !== 'actions' && key !== 'finish') {
      throw new OutboxError(`has an unknown key "${key}"`);
    }
  }
  if (value['version'] !== 1) throw new OutboxError('"version" must be 1');
  const actions = value['actions'];
  if (!Array.isArray(actions)) throw new OutboxError('"actions" must be an array');
  if (actions.length > MAX_OUTBOX_ACTIONS) {
    throw new OutboxError(`"actions" has ${actions.length} requests; the limit is ${MAX_OUTBOX_ACTIONS}`);
  }
  let pushes = 0;
  actions.forEach((entry: unknown, i) => {
    if (!isPlainObject(entry)) throw new OutboxError(`request ${i + 1} must be an object`);
    const action = entry['action'];
    if (typeof action !== 'string') throw new OutboxError(`request ${i + 1} has no "action" name`);
    if (action === 'push_branch' || action === 'force_push_branch') pushes += 1;
  });
  if (pushes > 1) throw new OutboxError('asks for more than one push');
  const out: OutboxFile = { version: 1, actions: actions as Record<string, unknown>[] };
  if (value['finish'] !== undefined) out.finish = parseFinish(value['finish']);
  return out;
}
