import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { EngineClient } from '../../src/api/client.js';

/**
 * A fake claude that behaves like an agent session: it reads the prompt on stdin, connects to the Friday MCP
 * server named in --mcp-config exactly as claude would, runs the steps a test scripted, and prints the
 * stream-json lines the engine's run parser reads. The steps come from scenarios.json next to this script's
 * launcher, so a test can change them between runs.
 */
export type Step =
  | { call: string; args?: Record<string, unknown> }
  | { raw: { method: string; params: Record<string, unknown> }; withBinding?: boolean }
  | { write: string }
  | { wait: string }
  | { sleep: number };

export interface Scenario {
  match?: string;
  plugin?: string;
  steps: Step[];
  result?: boolean;
  costUsd?: number;
}

const dir = process.env['SCRIPTED_CLAUDE_DIR'] ?? path.dirname(process.argv[1] ?? '.');
const markers = path.join(dir, 'markers');
fs.mkdirSync(markers, { recursive: true });

const log = (entry: Record<string, unknown>): void => {
  fs.appendFileSync(path.join(dir, 'log.jsonl'), `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};
const emit = (obj: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};
const mark = (name: string): void => {
  fs.writeFileSync(path.join(markers, name), `${process.pid}\n`);
};

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv[at + 1];
};

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const prompt = Buffer.concat(chunks).toString('utf8');
fs.writeFileSync(path.join(dir, `prompt-${process.pid}.txt`), prompt);
fs.writeFileSync(path.join(dir, `argv-${process.pid}.txt`), argv.join('\n'));
fs.writeFileSync(
  path.join(dir, `env-${process.pid}.txt`),
  Object.entries(process.env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n'),
);

const scenarios = JSON.parse(fs.readFileSync(path.join(dir, 'scenarios.json'), 'utf8')) as Scenario[];
const scenario = scenarios.find((s) => s.match === undefined || new RegExp(s.match).test(prompt)) ?? scenarios[0];
if (scenario === undefined) throw new Error('scenarios.json has no scenario');

const configPath = flag('--mcp-config');
if (configPath === undefined) throw new Error('--mcp-config is missing');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
  mcpServers: { friday: { command: string; args: string[]; env: Record<string, string> } };
};
const server = config.mcpServers.friday;
const binding = server.env['FRIDAY_RUN_BINDING'] ?? '';
const sessionId = `sess-${process.pid}`;

emit({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  cwd: fs.realpathSync(process.cwd()),
  permissionMode: 'dontAsk',
  plugins: [{ name: scenario.plugin ?? 'friday-pipelines' }, { name: 'cc-plugin-easel' }],
  plugin_errors: [],
  skills: [],
  mcp_servers: [{ name: 'friday', status: 'connected' }],
});
emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } });
mark(`started-${process.pid}`);

const client = new Client({ name: 'scripted-claude', version: '0' });
await client.connect(
  new StdioClientTransport({ command: server.command, args: server.args, env: server.env, stderr: 'ignore' }),
);

const waitFor = async (name: string): Promise<void> => {
  const file = path.join(markers, name);
  for (let i = 0; i < 2400 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
};

for (const step of scenario.steps) {
  if ('call' in step) {
    const reply = (await client.callTool({ name: step.call, arguments: step.args ?? {} }).catch((e: unknown) => ({
      isError: true,
      content: [{ type: 'text', text: `THROWN ${String(e)}` }],
    }))) as { isError?: boolean; content?: { type: string; text?: string }[] };
    const text = (reply.content ?? []).map((c) => c.text ?? '').join('\n');
    log({ call: step.call, args: step.args ?? {}, isError: reply.isError === true, text });
  } else if ('raw' in step) {
    const engine = new EngineClient({
      socketPath: path.join(server.env['FRIDAY_ROOT'] ?? '', 'app-support', 'engine.sock'),
      timeoutMs: 15_000,
      ...(step.withBinding === false ? {} : { binding }),
    });
    const outcome = await (engine.call as (m: string, p: unknown) => Promise<unknown>)
      .call(engine, step.raw.method, step.raw.params)
      .then(
        (result) => ({ ok: true, result }),
        (e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }),
      );
    await engine.close();
    log({ raw: step.raw.method, params: step.raw.params, ...outcome });
  } else if ('write' in step) {
    mark(step.write);
  } else if ('wait' in step) {
    await waitFor(step.wait);
  } else {
    await new Promise((r) => setTimeout(r, step.sleep));
  }
}

await client.close();
if (scenario.result !== false) {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'All done',
    total_cost_usd: scenario.costUsd ?? 0.12,
    session_id: sessionId,
    permission_denials: [],
  });
}
log({ done: true });
