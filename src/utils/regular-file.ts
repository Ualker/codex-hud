import * as fs from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

// Codex inputs may be symlinks. Validate the opened descriptor so a concurrent
// replacement cannot bypass the check. O_NONBLOCK avoids waiting on a FIFO
// before fstat can reject it. The caller owns a successfully returned handle.
const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

function regular(stat: fs.Stats): fs.Stats {
  if (!stat.isFile()) throw Object.assign(new Error('Input path is not a regular file'), { code: 'EINVAL' });
  return stat;
}

export function openRegularFileSync(file: string): { fd: number; stat: fs.Stats } {
  const fd = openInputSync(file);
  try {
    return { fd, stat: regular(fs.fstatSync(fd)) };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export async function openRegularFile(file: string): Promise<{ handle: FileHandle; stat: fs.Stats }> {
  const handle = await open(file, readFlags);
  try {
    return { handle, stat: regular(await handle.stat()) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readRegularText(file: string): Promise<string> {
  const { handle } = await openRegularFile(file);
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

// Count actual input bytes in the renderer. Do not patch Node's fs module
// or include names, contents, child processes or worker-thread reads.
let syncOpens = 0;
let syncReadBytes = 0;

export function syncInputStats() {
  return { syncOpens, syncReadBytes };
}

/** For callers with specialized descriptor lifetime or O_NOFOLLOW rules. */
export function openInputSync(file: string, flags = readFlags): number {
  const fd = fs.openSync(file, flags);
  syncOpens++;
  return fd;
}

export function readInputSync(fd: number, buffer: Buffer, position: number): number {
  const n = fs.readSync(fd, buffer, 0, buffer.length, position);
  syncReadBytes += n;
  return n;
}

export function readTextSync(input: string | number): string {
  const fd = typeof input === 'number' ? input : openRegularFileSync(input).fd;
  try {
    const bytes = fs.readFileSync(fd);
    syncReadBytes += bytes.length;
    return bytes.toString('utf8');
  } finally {
    if (typeof input === 'string') fs.closeSync(fd);
  }
}
