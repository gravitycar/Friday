import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ensureDir } from '../paths.js';
import { StoreTooNewError } from './errors.js';
import { MIGRATIONS } from './schema.js';

export type Db = Database.Database;

export function openDatabase(file: string): Db {
  ensureDir(path.dirname(file));
  const db = new Database(file);
  fs.chmodSync(file, 0o600);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  try {
    migrate(db, file);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

function migrate(db: Db, file: string): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > MIGRATIONS.length) throw new StoreTooNewError(file, current, MIGRATIONS.length);
  for (let i = current; i < MIGRATIONS.length; i++) {
    const sql = MIGRATIONS[i] as string;
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${i + 1}`);
    })();
  }
}
