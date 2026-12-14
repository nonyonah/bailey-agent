/**
 * The built web app: one React bundle, served by the same process as the API.
 *
 * It is compiled ahead of time (frontend/) and copied in as static files, so
 * this file only has to answer two questions: which file a path names, and how
 * long a browser may keep it. Hashed assets are immutable; the shell is not, so
 * a deploy is picked up on the next load.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export interface WebApp {
  /** Absolute path to the directory holding index.html and assets/. */
  readonly dir: string;
  /** The shell, or null when the app was never built into this image. */
  index(): Promise<Buffer | null>;
  /** One file under assets/, or null when the name is not one we ship. */
  asset(name: string): Promise<Buffer | null>;
  typeOf(name: string): string;
}

export function webAppAt(directory: string): WebApp {
  const root = path.resolve(directory);
  const index = path.join(root, 'index.html');
  const assets = path.join(root, 'assets');

  const read = async (file: string): Promise<Buffer | null> => {
    try {
      const info = await stat(file);
      if (!info.isFile()) return null;
      return await readFile(file);
    } catch {
      return null;
    }
  };

  return {
    dir: root,
    index: () => read(index),
    async asset(name) {
      // A name with a separator or a dot-dot is never one of ours.
      if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
      return read(path.join(assets, name));
    },
    typeOf(name) {
      return TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
    },
  };
}
