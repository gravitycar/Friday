import type { ActionGate } from '../../actions/gate.js';
import type { GateContext } from '../../actions/types.js';
import type { FinishHook } from '../../handback/processor.js';
import type { Logger } from '../../log.js';
import { promptValues } from '../../runs/prompt.js';
import type { Store } from '../../store/index.js';

export const MAX_REPLY_CHARS = 2_000;

export type ThreadReport = { fixed: true; text: string } | { fixed: false; reason: string };

const REPORT_LINE = /^Thread ([0-9a-f]{1,64}): (.+)$/gm;
const NOT_FIXED = /^not fixed:\s*(.*)$/i;

export function parseThreadReport(notes: string): Map<string, ThreadReport> {
  const out = new Map<string, ThreadReport>();
  for (const m of notes.matchAll(REPORT_LINE)) {
    const id = m[1] as string;
    const text = (m[2] as string).trim();
    const miss = NOT_FIXED.exec(text);
    out.set(id, miss === null ? { fixed: true, text } : { fixed: false, reason: miss[1]?.trim() || 'no reason given' });
  }
  return out;
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

export function mrCommentsFinishHook(deps: {
  store: Store;
  gate: Pick<ActionGate, 'request'>;
  log: Logger;
}): FinishHook {
  const { store, gate, log } = deps;
  return async (child, outcomes, finish) => {
    if (child.parent_handle === null) return;
    const parent = store.tasks.get(child.parent_handle);
    const push = outcomes.find((o) => o.action === 'push_branch' && (o.result === 'done' || o.result === 'would'));
    const pushed = push?.detail?.['pushed'];
    const short = typeof pushed === 'string' ? pushed.slice(0, 8) : null;
    const gctx: GateContext = {
      task: parent.handle,
      runId: null,
      origin: 'engine',
      ...(push?.result === 'would' ? { runMode: 'dry-run' as const } : {}),
    };
    const report = parseThreadReport(finish.notes);
    const problems: string[] = [];
    const ids = (promptValues(child)['thread_ids'] ?? '').split(',').filter((id) => id !== '');
    for (const thread of ids) {
      const r = report.get(thread);
      if (r === undefined) {
        problems.push(`Thread ${thread}: the fix task did not report on this thread`);
        continue;
      }
      if (!r.fixed) {
        problems.push(`Thread ${thread} was not fixed: ${r.reason}`);
        continue;
      }
      if (push === undefined) {
        problems.push(`Thread ${thread}: the fix task said it fixed this but handed back no commits`);
        continue;
      }
      const body = `${short === null ? 'Fixed' : `Fixed in ${short}`}: ${cut(r.text, MAX_REPLY_CHARS)}`;
      const reply = await gate.request(gctx, { action: 'reply_to_thread', ref: parent.ref, thread, body });
      if (reply.result === 'refused') {
        problems.push(`Thread ${thread}: Friday could not reply: ${reply.reason ?? 'refused'}`);
        continue;
      }
      const resolved = await gate.request(gctx, { action: 'resolve_thread', ref: parent.ref, thread });
      if (resolved.result === 'refused') {
        problems.push(`Thread ${thread}: Friday replied but could not resolve it: ${resolved.reason ?? 'refused'}`);
      }
    }
    if (problems.length > 0) {
      store.tasks.escalate(
        parent.handle,
        `The fix task ${child.name} left these threads for you:\n- ${problems.join('\n- ')}`,
      );
      log.info('fix task left threads for Mike', { task: parent.name, count: problems.length });
    }
  };
}
