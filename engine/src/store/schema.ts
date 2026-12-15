const MIGRATION_1 = `
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE CHECK (handle GLOB 'tk_[a-z2-7]*' AND length(handle) = 19),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  job TEXT NOT NULL CHECK (job IN ('reviews','mr-comments','pipelines','rebases','ad-hoc')),
  ref TEXT NOT NULL CHECK (length(ref) BETWEEN 1 AND 300),
  parent_id INTEGER REFERENCES tasks(id),
  status TEXT NOT NULL CHECK (status IN ('new','in progress','needs feedback','done-auto','done','cancelled')),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
  notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 32000),
  prompt TEXT NOT NULL DEFAULT '' CHECK (length(CAST(prompt AS BLOB)) <= 1048576),
  created_by TEXT NOT NULL CHECK (created_by IN ('job','mike','agent')),
  approved INTEGER NOT NULL CHECK (approved IN (0,1)),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  CHECK ((status IN ('done-auto','done','cancelled')) = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX tasks_one_open_per_job_ref ON tasks(job, ref) WHERE parent_id IS NULL AND closed_at IS NULL;
CREATE INDEX tasks_parent ON tasks(parent_id);
CREATE INDEX tasks_status_updated ON tasks(status, updated_at);
CREATE INDEX tasks_closed ON tasks(status, closed_at);
CREATE TRIGGER tasks_closed_never_reopens BEFORE UPDATE OF status, closed_at ON tasks
  WHEN OLD.closed_at IS NOT NULL AND (NEW.status IS NOT OLD.status OR NEW.closed_at IS NOT OLD.closed_at)
  BEGIN SELECT RAISE(ABORT, 'a closed task never reopens'); END;

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  host TEXT NOT NULL CHECK (host IN ('mac','bartleby')),
  folder TEXT NOT NULL CHECK (length(folder) > 0),
  session_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  cost_usd REAL CHECK (cost_usd IS NULL OR cost_usd >= 0),
  outcome TEXT CHECK (outcome IN ('reported','no_report','budget_cap','usage_limit','stopped','interrupted','failed')),
  outcome_detail TEXT,
  job_commit TEXT NOT NULL CHECK (length(job_commit) BETWEEN 7 AND 64),
  job_folder_dirty INTEGER NOT NULL CHECK (job_folder_dirty IN (0,1)),
  is_retry INTEGER NOT NULL DEFAULT 0 CHECK (is_retry IN (0,1)),
  CHECK ((ended_at IS NULL) = (outcome IS NULL))
);
CREATE UNIQUE INDEX runs_one_open_per_task ON runs(task_id) WHERE ended_at IS NULL;
CREATE INDEX runs_task ON runs(task_id, started_at);

CREATE TABLE actions (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  run_id INTEGER REFERENCES runs(id),
  job TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('reply_to_thread','resolve_thread','award_emoji','post_review_note',
    'post_mr_comment','retry_job','rebase_mr','push_branch','force_push_branch')),
  target TEXT NOT NULL CHECK (length(target) > 0),
  scope TEXT,
  result TEXT NOT NULL CHECK (result IN ('done','would','refused')),
  reason TEXT,
  at TEXT NOT NULL,
  CHECK ((result = 'refused') = (reason IS NOT NULL))
);
CREATE INDEX actions_task ON actions(task_id, at);
CREATE INDEX actions_count ON actions(job, action, result, scope);

CREATE TABLE handled (
  job TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (job, key)
);

CREATE TABLE engine_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  control TEXT NOT NULL CHECK (control IN ('running','paused','stopped')),
  usage_paused_until TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO engine_state (id, control, usage_paused_until, updated_at)
  VALUES (1, 'running', NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
`;

const MIGRATION_2 = `
ALTER TABLE actions ADD COLUMN detail TEXT CHECK (detail IS NULL OR length(detail) <= 100200);
`;

const MIGRATION_3 = `
ALTER TABLE tasks ADD COLUMN run_host TEXT CHECK (run_host IS NULL OR run_host IN ('mac','bartleby'));
`;

const MIGRATION_4 = `
ALTER TABLE runs ADD COLUMN run_key TEXT;
ALTER TABLE runs ADD COLUMN pid INTEGER;
`;

export const MIGRATIONS: readonly string[] = [MIGRATION_1, MIGRATION_2, MIGRATION_3, MIGRATION_4];
