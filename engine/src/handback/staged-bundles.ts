export class StagedBundles {
  private readonly files = new Map<string, string>();

  private key(task: string, runId: number): string {
    return `${task}:${runId}`;
  }

  put(task: string, runId: number, file: string): void {
    this.files.set(this.key(task, runId), file);
  }

  get(task: string, runId: number): string | null {
    return this.files.get(this.key(task, runId)) ?? null;
  }

  drop(task: string, runId: number): void {
    this.files.delete(this.key(task, runId));
  }
}
