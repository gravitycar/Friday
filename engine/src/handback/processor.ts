import fs from 'node:fs';
import path from 'node:path';
import type { ActionGate } from '../actions/gate.js';
import { MalformedActionRequestError } from '../actions/errors.js';
import type { ActionOutcome, GateContext } from '../actions/types.js';
import type { JobKey } from '../api/contract.js';
import type { HandbackContext, HandbackProcessor } from '../bartleby/handback.js';
import { BUNDLE_MAX_BYTES, OUTBOX_MAX_BYTES, type OutboxFile } from '../bartleby/protocol.js';
import { ensureDir, workRoot } from '../paths.js';
import type { Store, TaskRecord } from '../store/index.js';
import { OutboxError, parseOutbox } from './outbox.js';
import type { StagedBundles } from './staged-bundles.js';

export type FinishReport = NonNullable<OutboxFile['finish']>;
export type FinishHook = (task: TaskRecord, outcomes: readonly ActionOutcome[], finish: FinishReport) => Promise<void>;
export type FinishHooks = Partial<Record<JobKey, FinishHook>>;

export interface HandbackProcessorDeps {
  store: Store;
  gate: ActionGate;
  bundles: StagedBundles;
  hooks?: FinishHooks;
  root?: string;
}

const PUSH_ACTIONS = ['push_branch', 'force_push_branch'];

function isPush(entry: Record<string, unknown>): boolean {
  return PUSH_ACTIONS.includes(entry['action'] as string);
}

const NOTE_LIMIT = 32_000;
const NOTES_CUT = '\n[notes cut]';
const PROBLEMS_LIMIT = 8_000;

function fitNote(text: string, limit = NOTE_LIMIT): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const keep = Array.from(NOTES_CUT).length;
  return `${chars.slice(0, limit - keep).join('')}${NOTES_CUT}`;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createHandbackProcessor(deps: HandbackProcessorDeps): HandbackProcessor {
  const { store, gate, bundles } = deps;
  const root = deps.root ?? path.join(workRoot(), 'handback');

  const refuseOutbox = (handle: string, problem: string): { reported: boolean } => {
    store.tasks.escalate(handle, fitNote(`Friday refused the run's outbox: ${problem}`));
    return { reported: true };
  };

  const run = async (ctx: HandbackContext, dir: string): Promise<{ reported: boolean }> => {
    const handle = ctx.task.handle;
    const { files } = ctx;

    if (files.outbox === null) {
      if (files.bundle !== null) {
        store.tasks.appendNote(handle, 'The run handed back commits but wrote no outbox, so nothing was pushed.');
      }
      return { reported: false };
    }
    if (files.outbox.kind !== 'file') {
      return refuseOutbox(handle, `.friday/outbox.json is a ${files.outbox.kind}, not a regular file`);
    }
    if (files.outbox.size > OUTBOX_MAX_BYTES) {
      return refuseOutbox(handle, `.friday/outbox.json is larger than ${OUTBOX_MAX_BYTES} bytes`);
    }

    const outboxPath = path.join(dir, 'outbox.json');
    await ctx.remote.readFile(handle, 'outbox', outboxPath);
    if (fs.statSync(outboxPath).size > OUTBOX_MAX_BYTES) {
      return refuseOutbox(handle, `.friday/outbox.json is larger than ${OUTBOX_MAX_BYTES} bytes`);
    }
    let outbox: OutboxFile;
    try {
      outbox = parseOutbox(fs.readFileSync(outboxPath, 'utf8'));
    } catch (err) {
      if (err instanceof OutboxError) return refuseOutbox(handle, err.problem);
      throw err;
    }

    const requests = outbox.actions.map((entry, i) => ({ entry, n: i + 1 }));
    const push = requests.find((r) => isPush(r.entry));
    const problems: string[] = [];
    if (push !== undefined && files.bundle !== null) {
      if (files.bundle.kind !== 'file') {
        problems.push(
          `The bundle .friday/handback.bundle is a ${files.bundle.kind}, not a regular file, so it was not used.`,
        );
      } else if (files.bundle.size > BUNDLE_MAX_BYTES) {
        problems.push(`The bundle is larger than ${BUNDLE_MAX_BYTES} bytes, so it was not used.`);
      } else {
        const bundlePath = path.join(dir, 'handback.bundle');
        await ctx.remote.readFile(handle, 'bundle', bundlePath);
        if (fs.statSync(bundlePath).size <= BUNDLE_MAX_BYTES) bundles.put(handle, ctx.runId, bundlePath);
        else problems.push(`The bundle is larger than ${BUNDLE_MAX_BYTES} bytes, so it was not used.`);
      }
    }

    const gctx: GateContext = { task: handle, runId: ctx.runId, origin: 'outbox', runMode: ctx.job.settings.mode };
    const outcomes: ActionOutcome[] = [];
    const send = async (r: { entry: Record<string, unknown>; n: number }): Promise<boolean> => {
      const name = String(r.entry['action']);
      try {
        const outcome = await gate.request(gctx, { ...r.entry, ref: r.entry['ref'] ?? ctx.task.ref });
        outcomes.push(outcome);
        if (outcome.result === 'refused') {
          problems.push(`Request ${r.n} (${name}): ${outcome.reason ?? 'refused'}`);
          return false;
        }
        return true;
      } catch (err) {
        if (err instanceof MalformedActionRequestError) {
          problems.push(`Request ${r.n}: "${name}" is not an outward action.`);
          return false;
        }
        throw err;
      }
    };

    let pushOk = true;
    if (push !== undefined) {
      pushOk = await send(push);
      if (!pushOk) {
        const skipped = requests.length - 1;
        if (skipped > 0) {
          problems.push(
            `Friday did not send the other ${skipped} request${skipped === 1 ? '' : 's'} because the push failed.`,
          );
        }
      }
    }
    if (pushOk) {
      for (const r of requests) {
        if (r === push) continue;
        await send(r);
      }
    }
    if (push === undefined && files.bundle !== null) {
      problems.push('The run handed back commits but did not ask to push them.');
    }

    const finish = outbox.finish;
    if (problems.length > 0) {
      const head = fitNote(`Friday refused part of the run's outbox:\n- ${problems.join('\n- ')}`, PROBLEMS_LIMIT);
      const room = NOTE_LIMIT - Array.from(head).length - 2;
      const ownNotes = finish?.notes.trim() ?? '';
      const extra =
        ownNotes === '' || room < 100 ? '' : `\n\nThe run's own notes:\n${fitNote(`${ownNotes}`, room - 30)}`;
      store.tasks.escalate(handle, fitNote(`${head}${extra}`));
      return { reported: true };
    }
    if (finish === undefined) return { reported: false };
    if (finish.status === 'needs feedback') {
      store.tasks.escalate(handle, fitNote(finish.notes));
      return { reported: true };
    }
    const hook = deps.hooks?.[ctx.task.job];
    if (hook !== undefined) {
      try {
        await hook(store.tasks.get(handle), outcomes, finish);
      } catch (err) {
        store.tasks.escalate(handle, fitNote(`Friday could not finish the task's follow-up: ${message(err)}`));
        return { reported: true };
      }
    }
    store.tasks.close(handle, 'done-auto', {
      ...(finish.notes.trim() === '' ? {} : { note: fitNote(finish.notes) }),
      whenChildrenOpen: 'wait',
    });
    return { reported: true };
  };

  return {
    async process(ctx) {
      const dir = path.join(root, ctx.runKey);
      ensureDir(root);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        return await run(ctx, dir);
      } finally {
        bundles.drop(ctx.task.handle, ctx.runId);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
