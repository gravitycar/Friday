import type { Host } from '../../src/api/contract.js';
import type { HostLauncher, HostRunRequest } from '../../src/queue/types.js';
import type { RunReport } from '../../src/runs/launcher.js';
import type { Store } from '../../src/store/index.js';

interface Pending {
  req: HostRunRequest;
  settle: (r: RunReport | null) => void;
  fail: (e: unknown) => void;
}

export class FakeLauncher implements HostLauncher {
  readonly requests: HostRunRequest[] = [];
  readyReason: string | null = null;
  ignoreAbort = false;
  private readonly pending = new Map<string, Pending>();

  constructor(
    readonly host: Host,
    private readonly store?: Store,
  ) {}

  ready(): Promise<string | null> {
    return Promise.resolve(this.readyReason);
  }

  run(req: HostRunRequest): Promise<RunReport | null> {
    this.requests.push(req);
    return new Promise<RunReport | null>((resolve, reject) => {
      this.pending.set(req.task.handle, { req, settle: resolve, fail: reject });
      req.signal.addEventListener(
        'abort',
        () => {
          if (this.ignoreAbort) return;
          const reason: unknown = req.signal.reason;
          if (reason === 'shutdown') {
            resolve(null);
            return;
          }
          if (reason === 'stop') this.store?.tasks.escalate(req.task.handle, 'Stopped by Mike.');
          resolve(this.report('stopped'));
        },
        { once: true },
      );
    });
  }

  report(outcome: RunReport['outcome'], over: Partial<RunReport> = {}): RunReport {
    return {
      runId: 1,
      outcome,
      detail: null,
      costUsd: null,
      sessionId: null,
      usageLimit: null,
      permissionDenials: [],
      ...over,
    };
  }

  finish(handle: string, report: RunReport): void {
    this.pending.get(handle)?.settle(report);
    this.pending.delete(handle);
  }

  fail(handle: string, err: unknown): void {
    this.pending.get(handle)?.fail(err);
    this.pending.delete(handle);
  }
}
