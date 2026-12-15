import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as layout from '../src/bartleby/layout.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const scriptDir = path.join(repoRoot, 'bartleby');

function scriptFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? scriptFiles(p) : [p];
  });
}

function constants(): string[] {
  const out: string[] = [];
  for (const v of Object.values(layout)) {
    if (typeof v === 'string') out.push(...v.split(':'));
    else if (Array.isArray(v)) out.push(...(v as unknown[]).filter((x): x is string => typeof x === 'string'));
    else if (v && typeof v === 'object') out.push(...Object.values(v as Record<string, string>));
  }
  return out.filter((s) => s.startsWith('/srv/quickwin') || s.startsWith('/home/quickwin'));
}

const DATA_DIRS = [layout.BARTLEBY_LAYOUT.work, layout.BARTLEBY_LAYOUT.runs, layout.BARTLEBY_LAYOUT.env];

const INSTALLED_BIN = new Set([...fs.readdirSync(path.join(scriptDir, 'bin')), 'audit', 'runner']);

function installedBinPath(lit: string): boolean {
  const prefix = layout.BARTLEBY_LAYOUT.bin + '/';
  return lit.startsWith(prefix) && INSTALLED_BIN.has(lit.slice(prefix.length).split('/')[0] ?? '');
}

describe('bartleby layout', () => {
  it('keeps the agent PATH to absolute folders outside any home or work folder', () => {
    const entries = layout.BARTLEBY_AGENT_PATH.split(':');
    for (const e of entries) {
      assert.ok(e.startsWith('/'), e);
      assert.ok(!e.startsWith('/home/'), e);
      assert.ok(!e.startsWith(layout.BARTLEBY_LAYOUT.work), e);
    }
  });

  it('gives a node path the Bartleby permission rule accepts', () => {
    assert.match(layout.BARTLEBY_NODE, /^\/[A-Za-z0-9_./@+-]+$/);
  });

  it('lists only owned trees that exist in the layout', () => {
    for (const k of layout.OWNED_TREES) assert.ok(typeof layout.BARTLEBY_LAYOUT[k] === 'string');
  });

  it('matches every path literal in the scripts to a layout constant', () => {
    const known = constants();
    const bad: string[] = [];
    for (const file of scriptFiles(scriptDir)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\/(?:srv|home)\/quickwin(?:\/[A-Za-z0-9_.-]+)*/g)) {
        const lit = m[0];
        if (lit === '/srv/quickwin' || lit === '/home/quickwin') continue;
        const ok =
          known.some((k) => k === lit || k.startsWith(lit + '/')) ||
          DATA_DIRS.some((d) => lit.startsWith(d + '/')) ||
          installedBinPath(lit);
        if (!ok) bad.push(`${path.relative(repoRoot, file)}: ${lit}`);
      }
    }
    assert.deepEqual(bad, []);
  });

  it('lists the retired proof-of-concept files and worker leftovers', () => {
    assert.ok(layout.POC_BIN_FILES.includes('quickwin-claude.sh'));
    assert.deepEqual(
      [...layout.WORKER_POC_LEFTOVERS],
      ['/home/quickwin/.local/bin/claude', '/home/quickwin/.local/share/claude'],
    );
  });
});
