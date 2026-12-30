import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync } from 'node:fs';

const IS_WINDOWS = process.platform === 'win32';

// Some Linux filesystems reuse both the inode and the timestamp within a
// single redraw. Keep the original inode referenced through the comparison.
export function holdPublication(file: string, create = false) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  if (!create && IS_WINDOWS && lstatSync(file).isSymbolicLink()) {
    throw new Error('Expected an owned publication file');
  }
  const fd = openSync(file, create ? 'wx' : flags, 0o600);
  try {
    const own = fstatSync(fd, { bigint: true });
    if (!own.isFile() || (process.getuid && own.uid !== BigInt(process.getuid()))) {
      throw new Error('Expected an owned publication file');
    }
    let held = true;
    return {
      file,
      mtimeMs: Number(own.mtimeMs),
      current() {
        if (!held) return false;
        const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true });
        return stat?.dev === own.dev && stat.ino === own.ino && stat.ctimeNs === own.ctimeNs;
      },
      close() {
        if (!held) return;
        held = false;
        closeSync(fd);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export type Publication = ReturnType<typeof holdPublication>;

/** All callers use private directories. Releasing a retired claim cannot
 * remove the next owner's file or close a descriptor reused by the caller. */
export function claimFile(file: string): (() => void) | 'busy' | undefined {
  try {
    const claim = holdPublication(file, true);
    return () => {
      try {
        const owned = claim.current();
        if (IS_WINDOWS) claim.close();
        if (owned) unlinkSync(file);
      }
      catch { /* Another process may have reclaimed an expired file. */ }
      finally { claim.close(); }
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return;
    try {
      const peer = holdPublication(file);
      try {
        if (Math.abs(Date.now() - peer.mtimeMs) < 30_000) return 'busy';
        const owned = peer.current();
        if (IS_WINDOWS) peer.close();
        if (owned) unlinkSync(file);
      } finally { peer.close(); }
    } catch { /* Raced a release or the path is not an owned regular file. */ }
  }
}
