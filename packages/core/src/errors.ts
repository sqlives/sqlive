/**
 * The SQLite result code of an error a driver threw, whichever driver it was.
 *
 * SQLite gives one message for a whole family of failures: every `SQLITE_IOERR_*` says
 * "disk I/O error". The extended code is what tells a full disk from a failed fsync from a
 * `-shm` file that cannot be mapped, so it is the one to log or report.
 */
export type SqliteErrorCode = {
  /** The primary result code (the low 8 bits): 10 for `SQLITE_IOERR`. */
  code: number;
  /** The extended result code: 1034 for `SQLITE_IOERR_FSYNC`. The primary code when the driver gives only that. */
  extendedCode: number;
  /** The name of the extended code, `SQLITE_IOERR_FSYNC`; of the primary one when SQLite has no name for it. */
  name: string;
};

/** Primary result codes by number (sqlite3.h). */
const PRIMARY: Record<number, string> = {
  0: 'OK',
  1: 'ERROR',
  2: 'INTERNAL',
  3: 'PERM',
  4: 'ABORT',
  5: 'BUSY',
  6: 'LOCKED',
  7: 'NOMEM',
  8: 'READONLY',
  9: 'INTERRUPT',
  10: 'IOERR',
  11: 'CORRUPT',
  12: 'NOTFOUND',
  13: 'FULL',
  14: 'CANTOPEN',
  15: 'PROTOCOL',
  16: 'EMPTY',
  17: 'SCHEMA',
  18: 'TOOBIG',
  19: 'CONSTRAINT',
  20: 'MISMATCH',
  21: 'MISUSE',
  22: 'NOLFS',
  23: 'AUTH',
  24: 'FORMAT',
  25: 'RANGE',
  26: 'NOTADB',
  27: 'NOTICE',
  28: 'WARNING',
  100: 'ROW',
  101: 'DONE',
};

/**
 * Extended result codes, by primary code: the name at index `n` is the code `primary | (n << 8)`
 * (sqlite3.h). An empty string is a number SQLite does not use.
 */
const EXTENDED: Record<number, string[]> = {
  0: ['', 'LOAD_PERMANENTLY', 'SYMLINK'],
  1: ['', 'MISSING_COLLSEQ', 'RETRY', 'SNAPSHOT', 'RESERVESIZE', 'KEY', 'UNABLE'],
  4: ['', '', 'ROLLBACK'],
  5: ['', 'RECOVERY', 'SNAPSHOT', 'TIMEOUT'],
  6: ['', 'SHAREDCACHE', 'VTAB'],
  8: ['', 'RECOVERY', 'CANTLOCK', 'ROLLBACK', 'DBMOVED', 'CANTINIT', 'DIRECTORY'],
  10: [
    '',
    'READ',
    'SHORT_READ',
    'WRITE',
    'FSYNC',
    'DIR_FSYNC',
    'TRUNCATE',
    'FSTAT',
    'UNLOCK',
    'RDLOCK',
    'DELETE',
    'BLOCKED',
    'NOMEM',
    'ACCESS',
    'CHECKRESERVEDLOCK',
    'LOCK',
    'CLOSE',
    'DIR_CLOSE',
    'SHMOPEN',
    'SHMSIZE',
    'SHMLOCK',
    'SHMMAP',
    'SEEK',
    'DELETE_NOENT',
    'MMAP',
    'GETTEMPPATH',
    'CONVPATH',
    'VNODE',
    'AUTH',
    'BEGIN_ATOMIC',
    'COMMIT_ATOMIC',
    'ROLLBACK_ATOMIC',
    'DATA',
    'CORRUPTFS',
    'IN_PAGE',
    'BADKEY',
    'CODEC',
  ],
  11: ['', 'VTAB', 'SEQUENCE', 'INDEX'],
  14: ['', 'NOTEMPDIR', 'ISDIR', 'FULLPATH', 'CONVPATH', 'DIRTYWAL', 'SYMLINK'],
  19: [
    '',
    'CHECK',
    'COMMITHOOK',
    'FOREIGNKEY',
    'FUNCTION',
    'NOTNULL',
    'PRIMARYKEY',
    'TRIGGER',
    'UNIQUE',
    'VTAB',
    'ROWID',
    'PINNED',
    'DATATYPE',
  ],
  23: ['', 'USER'],
  27: ['', 'RECOVER_WAL', 'RECOVER_ROLLBACK', 'RBU'],
  28: ['', 'AUTOINDEX'],
};

/** The name of an SQLite result code, primary or extended: `SQLITE_IOERR_FSYNC` for 1034. */
export const sqliteCodeName = (code: number): string => {
  const primary = PRIMARY[code & 0xff];
  if (!primary) return `SQLITE_UNKNOWN(${code})`;
  const extended = code > 0xff ? EXTENDED[code & 0xff]?.[code >> 8] : undefined;
  return extended ? `SQLITE_${primary}_${extended}` : `SQLITE_${primary}`;
};

const isCode = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * Where each driver puts the code: op-sqlite as `extendedCode` (and the primary one as `code`),
 * `node:sqlite` as `errcode`, sqlite-wasm as `resultCode` (the web driver carries it out of its
 * worker). Never a bare numeric `code`: a `DOMException` has one too (20 for an `AbortError`).
 */
const codeOf = (err: any): number | undefined => {
  for (const value of [err.extendedCode, err.errcode, err.resultCode]) if (isCode(value)) return value;
  return undefined;
};

/**
 * The SQLite result code of `err`, from any driver: the error itself or one it was wrapped in
 * (`cause`). Undefined for an error SQLite did not raise (a bad option, a closed driver).
 *
 *     plugins: [{ name: 'report', onStatement: ({ error }) => {
 *       const sqlite = error && sqliteErrorCode(error);
 *       if (sqlite?.code === 10) report(error, { sqlite: sqlite.name }); // SQLITE_IOERR_*
 *     } }]
 */
export function sqliteErrorCode(err: unknown): SqliteErrorCode | undefined {
  // A few levels of `cause` at most, should an error ever point back at itself.
  for (let at: any = err, depth = 0; at && typeof at === 'object' && depth < 5; at = at.cause, depth++) {
    const extendedCode = codeOf(at);
    if (extendedCode === undefined) continue;
    return { code: extendedCode & 0xff, extendedCode, name: sqliteCodeName(extendedCode) };
  }
  return undefined;
}

/** The name of the error a web driver opens with where the browser has no OPFS. */
export const OPFS_UNSUPPORTED = 'OpfsUnsupportedError';

/**
 * Whether opening the web driver failed because the browser has no OPFS to give: an old one, or a
 * private window that refuses it. Trying again does not help; another browser does. Looks into the
 * errors it was wrapped in.
 */
export function isOpfsUnsupported(err: unknown): boolean {
  for (let at: any = err, depth = 0; at && typeof at === 'object' && depth < 5; at = at.cause, depth++) {
    if (at.name === OPFS_UNSUPPORTED) return true;
  }
  return false;
}

/** SQLITE_FULL */
const FULL = 13;

/**
 * Whether `err`, from any driver, says there is no room left to write: SQLITE_FULL, or the
 * `QuotaExceededError` a browser raises both for a full disk and for a site over its quota. Looks into
 * the errors it was wrapped in, as {@link sqliteErrorCode} does.
 */
export function isStorageFull(err: unknown): boolean {
  for (let at: any = err, depth = 0; at && typeof at === 'object' && depth < 5; at = at.cause, depth++) {
    const code = codeOf(at);
    if (at.name === 'QuotaExceededError' || (code !== undefined && (code & 0xff) === FULL)) return true;
  }
  return false;
}
