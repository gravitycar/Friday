export const BARTLEBY_USERS = { owner: 'mike', worker: 'quickwin' } as const;

export const BARTLEBY_LAYOUT = {
  root: '/srv/quickwin',
  bin: '/srv/quickwin/bin',
  toolchains: '/srv/quickwin/toolchains',
  etc: '/srv/quickwin/etc',
  env: '/srv/quickwin/env',
  runs: '/srv/quickwin/runs',
  work: '/srv/quickwin/work',
  ownerHome: '/home/mike',
  workerHome: '/home/quickwin',
} as const;

export const OWNED_TREES = ['bin', 'toolchains', 'etc', 'env', 'runs'] as const;

export const POC_LEFTOVERS = [
  '/srv/quickwin/mirrors',
  '/srv/quickwin/maps',
  '/srv/quickwin/work/ion',
  '/srv/quickwin/work/roost',
] as const;

export const POC_BIN_FILES = [
  'quickwin-claude.sh',
  'setup-quickwin-repos.sh',
  'setup-quickwin-maps.sh',
  'setup-quickwin-tools.sh',
  'setup-quickwin-user.sh',
] as const;

export const WORKER_POC_LEFTOVERS = ['/home/quickwin/.local/bin/claude', '/home/quickwin/.local/share/claude'] as const;

export const BARTLEBY_NODE = '/srv/quickwin/toolchains/node-22.23.4/bin/node';
export const BARTLEBY_CLAUDE = '/srv/quickwin/toolchains/claude/bin/claude';
export const BARTLEBY_GIT_CONFIG = '/srv/quickwin/etc/gitconfig';
export const ION_RESYNC_SCRIPT = '/srv/quickwin/bin/quickwin-resync-ion.sh';
export const GIT_CREDENTIAL_HELPER = '/srv/quickwin/bin/git-credential-gitlab-read';
export const OWNERSHIP_AUDIT = '/srv/quickwin/bin/ownership-audit.sh';
export const ION_ENV_DIR = '/srv/quickwin/env/ion';
export const ION_ENV_FILES = ['.env', 'packages/app/.env'] as const;
export const WORKER_READ_TOKEN_FILE = '/home/quickwin/.gitlab-read-token';
export const WORKER_CLAUDE_TOKEN_FILE = '/home/quickwin/.claude-oauth-token';

export const BARTLEBY_AGENT_PATH = [
  '/srv/quickwin/bin',
  '/srv/quickwin/toolchains/claude/bin',
  '/srv/quickwin/toolchains/node-22.23.4/bin',
  '/srv/quickwin/toolchains/go-1.26.10/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
].join(':');
