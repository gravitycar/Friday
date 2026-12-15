import { callEngine } from '../api/client.js';
import { runTokenSetup } from '../credentials/token-setup.js';
import { runMcpServer } from '../mcp/server.js';
import { defaultServiceDeps } from '../service/install.js';
import { runCli, type CliDeps } from './cli.js';

function defaultCliDeps(): CliDeps {
  return {
    io: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
    env: process.env,
    call: callEngine,
    service: () => defaultServiceDeps((line) => process.stdout.write(`${line}\n`)),
    tokenSetup: runTokenSetup,
    mcp: runMcpServer,
  };
}

process.exitCode = await runCli(process.argv.slice(2), defaultCliDeps());
