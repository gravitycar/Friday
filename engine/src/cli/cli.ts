import { callEngine, EngineApiError, EngineProtocolError, EngineUnreachableError } from '../api/client.js';
import type { EngineStatus } from '../api/generated/contract-types.js';
import { runTokenSetup, TokenRejectedError } from '../credentials/token-setup.js';
import { runMcpServer } from '../mcp/server.js';
import { engineStderrLogPath, ROOT_ENV } from '../paths.js';
import {
  CommandNameTakenError,
  EngineSilentError,
  installService,
  InstallPreflightError,
  InstallRecordError,
  LaunchctlError,
  NotInstalledError,
  PocAuditError,
  startService,
  uninstallService,
  type ServiceDeps,
} from '../service/install.js';
import { POC_ONLY_COMMANDS } from '../service/launcher.js';
import { McpRegistrationError } from '../service/mcp-registration.js';
import { controlCommand, formatStatus, statusCommand } from './engine-commands.js';

export { formatStatus };

export interface CliIo {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(on: boolean): void };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface CliDeps {
  io: CliIo;
  env: NodeJS.ProcessEnv;
  call: typeof callEngine;
  socketPath?: string;
  service: () => ServiceDeps;
  tokenSetup: typeof runTokenSetup;
  mcp: typeof runMcpServer;
}

export const EXIT = { ok: 0, failed: 1, usage: 2, notRunning: 3 } as const;

const SERVICE_ERRORS = [
  InstallPreflightError,
  PocAuditError,
  CommandNameTakenError,
  LaunchctlError,
  NotInstalledError,
  InstallRecordError,
  EngineSilentError,
  McpRegistrationError,
  TokenRejectedError,
  EngineProtocolError,
  EngineApiError,
];

export function usageText(): string {
  return [
    'Usage: friday <command>',
    '',
    '  status [--json]            Show the engine state',
    '  pause | resume | stop      Control the engine',
    '  start                      Start the engine service if it is down',
    '  token setup gitlab|shortcut  Store a token in the Keychain',
    '  mcp                        Run the Friday MCP server for your own sessions',
    '  install | uninstall        Install or remove the launchd service',
    '  poc <args>                 Run the proof-of-concept command',
    '',
    `While the POC is installed these also reach the POC: ${POC_ONLY_COMMANDS.join(', ')}.`,
    '',
  ].join('\n');
}

function say(io: CliIo, line: string): void {
  io.stdout.write(`${line}\n`);
}

function fail(io: CliIo, line: string): void {
  io.stderr.write(`${line}\n`);
}

async function dispatch(args: readonly string[], deps: CliDeps): Promise<number> {
  const { io } = deps;
  const [command, ...rest] = args;
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
      io.stdout.write(usageText());
      return EXIT.ok;
    case 'status':
      return statusCommand(deps, rest.includes('--json'));
    case 'pause':
    case 'resume':
    case 'stop':
      return controlCommand(deps, command);
    case 'start': {
      try {
        const running = await deps.call(
          'engine.status',
          {},
          deps.socketPath === undefined ? { timeoutMs: 2000 } : { socketPath: deps.socketPath, timeoutMs: 2000 },
        );
        say(io, 'Already running.');
        for (const line of formatStatus(running, null, null)) say(io, line);
        return EXIT.ok;
      } catch (e) {
        if (!(e instanceof EngineUnreachableError)) throw e;
      }
      const status: EngineStatus = await startService(deps.service());
      for (const line of formatStatus(status, null, null)) say(io, line);
      if (status.state === 'stopped' || status.state === 'paused') {
        say(io, 'Run friday resume to start work again.');
      }
      return EXIT.ok;
    }
    case 'token': {
      const kind = rest[1];
      if (rest[0] !== 'setup' || (kind !== 'gitlab' && kind !== 'shortcut') || rest.length !== 2) {
        fail(io, 'Usage: friday token setup gitlab|shortcut');
        return EXIT.usage;
      }
      const message = await deps.tokenSetup(kind, { input: io.stdin, output: io.stdout });
      say(io, message);
      return EXIT.ok;
    }
    case 'mcp':
      if ((deps.env['FRIDAY_RUN_BINDING'] ?? '') !== '') {
        fail(io, "friday mcp is for Mike's own sessions. Friday's runs use their own bound server.");
        return EXIT.usage;
      }
      await deps.mcp();
      return EXIT.ok;
    case 'install': {
      if ((deps.env[ROOT_ENV] ?? '') !== '') {
        fail(
          io,
          `friday install refuses to run while ${ROOT_ENV} is set; the service would use other folders than the command.`,
        );
        return EXIT.usage;
      }
      const result = await installService(deps.service());
      say(io, `POC audit (${result.audit.pocBin ?? 'no POC found'}):`);
      for (const e of result.audit.entries) say(io, `  ${e.kind}: ${e.where}: ${e.status}. ${e.detail}`);
      say(io, `Service plist: ${result.record.plist}`);
      say(io, `Command: ${result.record.command}`);
      if (result.status === null) {
        fail(io, `The engine did not answer within 20 s. See ${engineStderrLogPath()}.`);
        return EXIT.failed;
      }
      for (const line of formatStatus(result.status, null, null)) say(io, line);
      return EXIT.ok;
    }
    case 'uninstall':
      await uninstallService(deps.service());
      say(io, 'Friday service uninstalled.');
      return EXIT.ok;
    default:
      fail(io, `Unknown command ${command}.`);
      io.stderr.write(usageText());
      return EXIT.usage;
  }
}

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    return await dispatch(argv, deps);
  } catch (e) {
    if (e instanceof EngineUnreachableError) {
      fail(deps.io, "Friday's engine is not running. Start it with friday start.");
      return EXIT.notRunning;
    }
    if (SERVICE_ERRORS.some((c) => e instanceof c)) {
      fail(deps.io, (e as Error).message);
      return EXIT.failed;
    }
    throw e;
  }
}
