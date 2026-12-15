import { appendFile } from 'node:fs/promises';

/** @param {string} path */
export function createLogWriter(path) {
  let pending = Promise.resolve();
  let failure;
  return {
    /** @param {string} text */
    write(text) {
      pending = pending
        .then(() => appendFile(path, text))
        .catch((error) => {
          failure ??= error;
        });
    },
    async close() {
      await pending;
      if (failure) throw failure;
    },
  };
}
