import { startEngine } from './engine.js';

const handle = await startEngine().catch((err: unknown) => {
  process.stderr.write(`Friday engine failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => void handle.stop(sig).finally(() => process.exit(0)));
}
process.on('uncaughtException', (err) => {
  handle.context.log.error('uncaught exception', { error: String(err) });
  void handle.stop('crash').finally(() => process.exit(1));
});
process.on('unhandledRejection', (err) => {
  handle.context.log.error('unhandled rejection', { error: String(err) });
  void handle.stop('crash').finally(() => process.exit(1));
});
