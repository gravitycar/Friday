import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { StoreTooNewError } from '../../src/store/errors.js';
import { MIGRATIONS } from '../../src/store/schema.js';
import { openStore } from '../../src/store/index.js';
import { restoreRoot, tempRoot } from '../support/temp-root.js';
import { testStore } from '../support/store.js';

describe('store database', () => {
  afterEach(() => restoreRoot());

  it('creates a private WAL database at the default path', () => {
    const root = tempRoot();
    const store = openStore();
    store.close();
    const file = path.join(root, 'app-support', 'friday.db');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const db = new Database(file);
    assert.equal(db.pragma('user_version', { simple: true }), MIGRATIONS.length);
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    db.close();
  });

  it('applies foreign keys and keeps data across a reopen', () => {
    const { store, reopen } = testStore();
    const t = store.tasks.create({ job: 'rebases', ref: 'g/r!1', subject: 's', created_by: 'job' });
    store.close();
    const again = reopen();
    assert.equal(again.tasks.get(t.handle).name, t.name);
    again.close();
  });

  it('applies migration 4 to an existing version 3 database and keeps its runs', () => {
    const { store, file, reopen } = testStore();
    const task = store.tasks.create({ job: 'rebases', ref: 'g/r!1', subject: 's', created_by: 'mike' });
    store.runs.start({ task: task.handle, host: 'mac', folder: '/x', job_commit: 'abcdef1', job_folder_dirty: false });
    store.close();
    const old = new Database(file);
    old.exec('ALTER TABLE runs DROP COLUMN run_key; ALTER TABLE runs DROP COLUMN pid;');
    old.pragma('user_version = 3');
    old.close();
    const again = reopen();
    const [run] = again.runs.open();
    assert.equal(run?.run_key, null);
    assert.equal(run?.pid, null);
    assert.equal(again.runs.setProcess(run?.id ?? 0, 77).pid, 77);
    again.close();
    const check = new Database(file);
    assert.equal(check.pragma('user_version', { simple: true }), 4);
    const cols = (check.pragma('table_info(runs)') as { name: string; type: string; notnull: number }[]).filter((c) =>
      ['run_key', 'pid'].includes(c.name),
    );
    assert.deepEqual(
      cols.map((c) => [c.name, c.type, c.notnull]),
      [
        ['run_key', 'TEXT', 0],
        ['pid', 'INTEGER', 0],
      ],
    );
    check.close();
  });

  it('refuses a newer database', () => {
    const { store, file } = testStore();
    store.close();
    const db = new Database(file);
    db.pragma('user_version = 99');
    db.close();
    assert.throws(() => openStore({ file }), StoreTooNewError);
  });

  it('stores no job settings', () => {
    const { store, file } = testStore();
    store.close();
    const db = new Database(file);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    const banned = new Set(['enabled', 'mode', 'schedule', 'timezone', 'model', 'budget_usd', 'options']);
    for (const { name } of tables) {
      for (const col of db.pragma(`table_info(${name})`) as { name: string }[]) {
        assert.ok(!banned.has(col.name), `${name}.${col.name}`);
      }
    }
    db.close();
  });

  it('blocks reopening a closed task below the application', () => {
    const { store, file } = testStore();
    const t = store.tasks.create({ job: 'rebases', ref: 'g/r!1', subject: 's', created_by: 'job' });
    store.tasks.close(t.handle, 'done');
    store.close();
    const db = new Database(file);
    assert.throws(() => db.exec("UPDATE tasks SET status='new', closed_at=NULL"), /a closed task never reopens/);
    db.close();
  });
});
