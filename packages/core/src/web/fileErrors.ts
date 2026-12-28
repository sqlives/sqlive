/** An error the browser raised, as it crosses from the worker. */
export type FileError = { name: string; message: string };

export type FileErrors = {
  /** The first error since `clear`: later ones come from cleaning up after it. */
  first(): FileError | undefined;
  clear(): void;
};

/**
 * Remembers what the browser said when a write to an OPFS file failed. sqlite-wasm answers SQLite
 * with a plain SQLITE_IOERR for any of them, so a full disk (`QuotaExceededError`) would look like
 * every other I/O error. The calls behave as before: what they throw is thrown on.
 *
 * Changes the prototype, in the worker's own scope only.
 */
export const watchFileErrors = (scope: any): FileErrors => {
  let error: FileError | undefined;
  const proto = scope.FileSystemSyncAccessHandle?.prototype;
  for (const method of ['write', 'truncate', 'flush']) {
    const original = proto?.[method];
    if (typeof original !== 'function') continue;
    proto[method] = function (this: unknown, ...args: unknown[]) {
      try {
        return original.apply(this, args);
      } catch (err: any) {
        error ??= { name: err?.name || 'Error', message: String(err?.message || err) };
        throw err;
      }
    };
  }
  return { first: () => error, clear: () => (error = undefined) };
};
