// "There is none" and "it could not be read" are two answers. A missing file or folder is the first one; every
// other failure (no permission, a folder macOS keeps from this process, a disk error) is the second, and a
// command that shows a record says it instead of an empty list.

/** @param {any} e @returns {boolean} true when nothing is there to read */
function isMissing(e) {
  return !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
}

/** @param {any} e @returns {string} the short cause: the system's code, or the message */
function causeOf(e) {
  return String((e && (e.code || e.message)) || 'unknown error');
}

/**
 * The error of a record that is there and cannot be read.
 * @param {string} what  what the reader wanted ("the ledger")
 * @param {string} file
 * @param {any} e
 * @returns {Error & {code: string, cause?: any}}
 */
function unreadable(what, file, e) {
  const err = /** @type {any} */ (new Error(what + ' could not be read (' + causeOf(e) + '): ' + file));
  err.code = 'UNREADABLE';
  err.cause = e;
  return err;
}

export { isMissing, causeOf, unreadable };
