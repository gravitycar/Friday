import { runMcpServer } from './server.js';

const BINDING_RE = /^rb_[a-z2-7]{32}$/;

const raw = process.env['FRIDAY_RUN_BINDING'];
if (raw !== undefined && raw !== '' && !BINDING_RE.test(raw)) {
  process.stderr.write('FRIDAY_RUN_BINDING is not a run binding, so the Friday MCP server will not start.\n');
  process.exit(1);
}
await runMcpServer({ ...(raw === undefined || raw === '' ? {} : { binding: raw }) });
