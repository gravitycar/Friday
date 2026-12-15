import fs from 'node:fs';
import path from 'node:path';

export interface FakePoc {
  home: string;
  pocBin: string;
  pocDir: string;
}

export function makeFakePoc(home: string, opts: { plist?: string } = {}): FakePoc {
  const pocDir = path.join(home, 'projects', 'mike_agentic_programming_system', 'plugins', 'friday');
  const pocBin = path.join(pocDir, 'bin', 'friday');
  fs.mkdirSync(path.join(pocDir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(pocDir, 'dist', 'src'), { recursive: true });
  fs.mkdirSync(path.join(pocDir, 'inbox'), { recursive: true });
  fs.writeFileSync(pocBin, '#!/bin/sh\necho "poc $@"\nexit "${POC_EXIT:-0}"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(pocDir, 'dist', 'src', 'runner.js'), "PATH: `${binDir}:${process.env.PATH ?? ''}`\n");
  fs.writeFileSync(
    path.join(pocDir, 'dist', 'src', 'paths.js'),
    "export const FRIDAY_BIN = path.join(PLUGIN_DIR, 'bin', 'friday');\n",
  );
  fs.writeFileSync(
    path.join(pocDir, 'inbox', 'friday.1m.sh'),
    '#!/usr/bin/env bash\nFRIDAY="$(cd -P "$(dirname "$SRC")/../bin" && pwd)/friday"\n',
  );
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.symlinkSync(pocBin, path.join(home, '.local', 'bin', 'friday'));
  if (opts.plist !== undefined) {
    const dir = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'com.mike.friday.pipeline-watch.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>com.mike.friday.pipeline-watch</string><key>ProgramArguments</key><array><string>${opts.plist}</string><string>run</string></array></dict></plist>\n`,
    );
  }
  return { home, pocBin, pocDir };
}
