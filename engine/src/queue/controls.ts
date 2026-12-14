import type { EngineControl as ApiControl, EngineState } from '../api/contract.js';
import type { Logger } from '../log.js';
import type { UsageLimitSignal } from '../runs/stream.js';
import type { Clock } from '../scheduler/types.js';
import type { PersistedEngineState, Store } from '../store/index.js';
import { EngineControlNotAllowedError } from './errors.js';
import type { RunQueue } from './queue.js';
import type { EngineControlView } from './types.js';
import { usagePauseUntil } from './usage.js';

export const STOP_WAIT_MS = 15_000;

export function engineStateOf(
  p: PersistedEngineState,
  now: Date,
): { state: EngineState; usage_paused_until: string | null } {
  if (p.control === 'stopped') return { state: 'stopped', usage_paused_until: null };
  if (p.control === 'paused') return { state: 'paused', usage_paused_until: null };
  if (p.usage_paused_until !== null && new Date(p.usage_paused_until).getTime() > now.getTime()) {
    return { state: 'paused_usage', usage_paused_until: p.usage_paused_until };
  }
  return { state: 'running', usage_paused_until: null };
}

export function controlsFor(state: EngineState): ApiControl[] {
  switch (state) {
    case 'running':
    case 'paused_usage':
      return ['pause', 'stop'];
    case 'paused':
      return ['resume', 'stop'];
    case 'stopped':
      return ['resume'];
    default: {
      const unhandled: never = state;
      throw new Error(`No controls are defined for the engine state ${String(unhandled)}`);
    }
  }
}

export interface EngineControlsDeps {
  store: Store;
  queue: RunQueue;
  clock: Clock;
  log: Logger;
}

export class EngineControls {
  constructor(private readonly deps: EngineControlsDeps) {}

  view(): EngineControlView {
    const { store, queue, clock } = this.deps;
    const derived = engineStateOf(store.engine.get(), clock.now());
    return { ...derived, controls: controlsFor(derived.state), running: queue.running() };
  }

  pause(): EngineControlView {
    const { store, log } = this.deps;
    if (store.engine.get().control === 'stopped') {
      throw new EngineControlNotAllowedError('The engine is stopped. Resume it first.');
    }
    store.engine.setControl('paused');
    log.info('engine paused');
    return this.view();
  }

  resume(): EngineControlView {
    const { store, queue, log } = this.deps;
    store.engine.setControl('running');
    log.info('engine resumed');
    queue.wake();
    return this.view();
  }

  async stop(): Promise<EngineControlView> {
    const { store, queue, log } = this.deps;
    store.engine.setControl('stopped');
    log.info('engine stopped by request');
    queue.abortAll('stop');
    await queue.idle(STOP_WAIT_MS);
    return this.view();
  }

  noteUsageLimit(signal: UsageLimitSignal): void {
    const { store, clock, log } = this.deps;
    const now = clock.now();
    let until = usagePauseUntil(signal, now);
    const stored = store.engine.get().usage_paused_until;
    if (stored !== null && new Date(stored).getTime() > until.getTime()) until = new Date(stored);
    store.engine.setUsagePause(until.toISOString());
    log.warn('usage limit reached; runs are paused', {
      until: until.toISOString(),
      kind: signal.kind,
      source: signal.source,
    });
  }

  usagePausedUntil(): Date | null {
    const { store, clock, log } = this.deps;
    const stored = store.engine.get().usage_paused_until;
    if (stored === null) return null;
    const until = new Date(stored);
    if (until.getTime() > clock.now().getTime()) return until;
    store.engine.setUsagePause(null);
    log.info('usage pause ended');
    return null;
  }
}
