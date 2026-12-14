import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';

export interface AtomicWriteHooks {
  beforeRename?: () => void | Promise<void>;
}

export async function writeFileAtomic(
  file: string,
  text: string,
  mode?: number,
  hooks?: AtomicWriteHooks,
): Promise<void> {
  let finalMode = mode ?? 0o644;
  if (mode === undefined) {
    try {
      finalMode = (await fs.stat(file)).mode & 0o777;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  const tmp = `${file}.friday-tmp-${randomBytes(6).toString('hex')}`;
  try {
    const handle = await fs.open(tmp, 'wx', finalMode);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await hooks?.beforeRename?.();
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}
