import { closeSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Each name comes from the program, never from a path stored in a submitted manifest. */
export function writeProject(directory, files) {
  // Non-recursive mkdir claims this name atomically, including against a
  // competing creator. A pre-existing directory or symlink is never reused.
  mkdirSync(directory, { mode: 0o700 });
  const created = [];
  try {
    for (const [name, content] of files) {
      const path = join(directory, name);
      const fd = openSync(path, "wx");
      created.push(path);
      try { writeFileSync(fd, content); } finally { closeSync(fd); }
    }
  } catch (error) {
    // Roll back only files we opened exclusively. Never remove a tree.
    for (const path of created) {
      try { unlinkSync(path); } catch { /* Keep the original error. */ }
    }
    try { rmdirSync(directory); } catch { /* Leave any other files intact. */ }
    throw error;
  }
}
