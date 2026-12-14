import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import { toApiError } from '../src/api/errors.js';
import { createMcpHandlers, MAX_READ_BYTES } from '../src/api/mcp-handlers.js';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { GitLabClient } from '../src/gitlab/client.js';
import { HttpsGitLabTransport } from '../src/gitlab/transport.js';
import { createLogger } from '../src/log.js';
import { refusal } from './support/api.js';
import { startLocalServer, type LocalServer } from './support/local-http.js';
import { testMcp, type McpRig } from './support/mcp.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const TOKEN = 'glpat-' + 'q'.repeat(20); // gitleaks:allow
const MR = 'projects/metarouter%2Fion/merge_requests/4657';
const MiB = 1_048_576;

async function withRig(
  routes: Parameters<typeof testMcp>[0],
  fn: (rig: McpRig, token: string) => Promise<void>,
): Promise<void> {
  const rig = await testMcp(routes);
  try {
    await fn(rig, rig.boundRun().token);
  } finally {
    await rig.close();
  }
}

describe('gitlab_read size handling', () => {
  it('keeps the tail of a long log from a line start and flags the cut', async () => {
    const lines = Array.from({ length: 250_000 }, (_, i) => `line ${String(i).padStart(7, '0')} output`);
    const trace = lines.join('\n');
    assert.ok(Buffer.byteLength(trace) > 3 * MiB);
    await withRig({ gitlabRoutes: [['GET /jobs/88/trace$', () => trace]] }, async (rig, token) => {
      const res = await rig
        .engine(token)
        .call('mcp.gitlabRead', { path: 'projects/metarouter%2Fion/jobs/88/trace', as_text: true });
      const text = res.data as string;
      assert.equal(res.truncated, true);
      assert.ok(Buffer.byteLength(text) <= MAX_READ_BYTES);
      assert.ok(text.endsWith(lines[lines.length - 1] as string));
      assert.ok(text.startsWith('line '));
      assert.ok(trace.endsWith(text));
      assert.ok(!text.includes(lines[0] as string));
    });
  });

  it('returns a text answer under the cap whole', async () => {
    await withRig({ gitlabRoutes: [['GET /jobs/88/trace$', () => 'short\nlog']] }, async (rig, token) => {
      const res = await rig
        .engine(token)
        .call('mcp.gitlabRead', { path: 'projects/metarouter%2Fion/jobs/88/trace', as_text: true });
      assert.deepEqual(res, { data: 'short\nlog', truncated: false });
    });
  });

  it('fits a multi-byte or escape-heavy log under the 4 MiB message cap', async () => {
    const line = '"\\\n'.repeat(1) + 'x'.repeat(10);
    const trace = Array.from({ length: 400_000 }, () => line).join('\n');
    await withRig({ gitlabRoutes: [['GET /jobs/88/trace$', () => trace]] }, async (rig, token) => {
      const res = await rig
        .engine(token)
        .call('mcp.gitlabRead', { path: 'projects/metarouter%2Fion/jobs/88/trace', as_text: true });
      assert.equal(res.truncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(res)) < 4 * MiB);
    });
  });

  it('refuses JSON larger than 1 MiB instead of cutting it', async () => {
    const big = Array.from({ length: 2000 }, (_, i) => ({ i, pad: 'p'.repeat(1000) }));
    await withRig(
      { gitlabRoutes: [['GET ' + MR.replace('?', '\\?') + '/changes$', () => big]] },
      async (rig, token) => {
        const err = await refusal(rig.engine(token).call('mcp.gitlabRead', { path: `${MR}/changes` }));
        assert.equal(err.code, 'invalid_value');
        assert.equal(err.field, 'path');
      },
    );
  });
});

describe('gitlab_read errors', () => {
  const servers: LocalServer[] = [];
  after(async () => {
    for (const s of servers) await s.close();
  });

  async function readThrough(
    status: number | 'closed',
    body: 'plain' | 'echo',
  ): Promise<{ message: string; code: string; sent: string | undefined }> {
    const rig = await testMcp();
    try {
      const s = await startLocalServer((req, res) => {
        if (status === 'closed') {
          res.socket?.destroy();
          return;
        }
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(
          body === 'echo'
            ? `denied for ${String(req.headers['private-token'])} authorization ${String(req.headers['authorization'])}`
            : 'denied',
        );
      });
      servers.push(s);
      const transport = new HttpsGitLabTransport({ tokens: new MemoryTokenStore({ gitlab: TOKEN }), baseUrl: s.url });
      const log = createLogger({ name: 'test', sink: () => undefined });
      const handlers = createMcpHandlers({
        store: rig.store,
        jobs: rig.jobs,
        bindings: rig.bindings,
        gate: rig.gate,
        gitlab: new GitLabClient({ transport, maxRateLimitRetries: 0 }).reader(),
        queue: rig.queue,
        log,
        checkout: () => null,
      });
      const { token } = rig.boundRun();
      const request = { binding: token } as never;
      try {
        await handlers['mcp.gitlabRead']({ path: MR }, { request });
      } catch (err) {
        const api = toApiError(err, log);
        return { ...api, sent: s.requests[0]?.headers['private-token'] as string | undefined };
      }
      throw new Error('expected a refusal');
    } finally {
      await rig.close();
    }
  }

  it('keeps the token and header names out of the message for ordinary error answers', async () => {
    for (const status of [401, 403, 404, 500]) {
      const out = await readThrough(status, 'plain');
      assert.equal(out.sent, TOKEN, 'the transport really sent the token');
      assert.ok(!out.message.includes(TOKEN), `status ${status}: ${out.message}`);
      assert.ok(!/authorization/i.test(out.message), `status ${status}: ${out.message}`);
    }
  });

  it('keeps the token out of the message when GitLab echoes the request headers', async () => {
    for (const status of [401, 403, 404, 500]) {
      const out = await readThrough(status, 'echo');
      assert.ok(!out.message.includes(TOKEN), `status ${status}: ${out.message}`);
      assert.ok(!/glpat-/.test(out.message), `status ${status}: ${out.message}`);
    }
  });

  it('keeps the token out of the message when the connection fails', async () => {
    const out = await readThrough('closed', 'plain');
    assert.ok(!out.message.includes(TOKEN), out.message);
  });

  it('maps a 404 to not_found', async () => {
    assert.equal((await readThrough(404, 'plain')).code, 'not_found');
  });
});
