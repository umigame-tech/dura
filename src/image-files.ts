import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ImageStore } from "./images";

/**
 * Node: each image is a file under `dir` (by default `images/` next to the SQLite file, so one volume holds both).
 * Keys are `<state id>/<image id>`; both parts are made of URL-safe characters, so they are safe as path segments.
 */
export function fileImageStore(dir: string): ImageStore {
  const root = resolve(dir);
  const pathOf = (key: string) => {
    const path = resolve(root, key);
    if (!path.startsWith(`${root}/`) && !path.startsWith(`${root}\\`)) throw new Error(`Image key escapes the image directory: ${key}`);
    return path;
  };
  return {
    async put(key, data) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      // Written whole under another name first, so a crash never leaves half an image under the real one.
      const tmp = `${path}.tmp`;
      await writeFile(tmp, data);
      await rename(tmp, path);
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(pathOf(key)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
  };
}

/** The default image directory for a database file. */
export const imageDirFor = (dbPath: string) => join(dirname(resolve(dbPath)), "images");
