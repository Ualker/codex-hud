import { realpath } from 'node:fs/promises';
import { openRegularFile } from './regular-file.js';
import { asRecord, auxiliaryThread } from '../protocol/rollout-record.js';

const INITIAL_READ_BYTES = 64 * 1024;
const MAX_META_LINE_BYTES = 2 * 1024 * 1024;

/** A new root here can be /new or /fork. Skip unrelated roots and auxiliary threads. */
export async function isRootRolloutForCwd(filePath: string, cwd: string): Promise<boolean> {
  if (!filePath.endsWith('.jsonl'))
    return false;
  let handle;
  try {
    ({ handle } = await openRegularFile(filePath));
    const chunks: Buffer[] = [];
    let total = 0;
    let newlineAt = -1;
    while (total < MAX_META_LINE_BYTES) {
      const size = Math.min(INITIAL_READ_BYTES, MAX_META_LINE_BYTES - total);
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, total);
      if (bytesRead === 0) break;
      const slice = buffer.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(slice.subarray(0, nl));
        newlineAt = total + nl;
        break;
      }
      chunks.push(slice);
      total += bytesRead;
    }
    if (chunks.length === 0) return false;
    // If the line exceeded the cap without a newline, it cannot be parsed safely.
    if (newlineAt < 0 && total >= MAX_META_LINE_BYTES) return false;
    const first = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString('utf8');
    const entry = asRecord(JSON.parse(first)), meta = asRecord(entry?.payload);
    if (entry?.type !== 'session_meta' || typeof meta?.cwd !== 'string' || auxiliaryThread(meta.thread_source, meta.source))
      return false;
    return (await realpath(meta.cwd)) === cwd;
  }
  catch {
    return false;
  }
  finally {
    await handle?.close();
  }
}
