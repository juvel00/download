/**
 * backend/storage.mjs — Storage and cache abstraction layer.
 * Default implementation: LocalStorageAdapter backed by ./cache.
 *
 * Interface:
 *   - hasCached(key) -> Promise<{ metadata } | null>
 *   - saveOutput(key, localMediaPath, metadata) -> Promise<void>
 *   - getDownloadStream(key) -> Promise<{ stream, size, filename, ext, contentType }>
 *   - isBlocked(key) -> Promise<boolean>
 *
 * Built with zero external dependencies using only Node.js built-in modules.
 */

import { createReadStream, existsSync } from "node:fs";
import {
  readFile,
  stat,
  mkdir,
  writeFile,
  access,
  rename,
  rm,
  readdir,
  unlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";

function sanitizeFilename(title, fallback = "video") {
  return (title || fallback)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function resolveExt(metaExt, key) {
  if (metaExt === "mp3" || metaExt === "mp4") return metaExt;
  return key.endsWith("_mp3") ? "mp3" : "mp4";
}

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

class LocalStorageAdapter {
  constructor(baseDir) {
    const ROOT = import.meta.dirname;
    const defaultDir = existsSync(join(ROOT, "cache"))
      ? resolve(join(ROOT, "cache"))
      : resolve(join(ROOT, "..", "cache"));

    this.cacheDir = baseDir ? resolve(baseDir) : defaultDir;
    this.tmpBaseDir = join(this.cacheDir, ".tmp");
    this.blockedKeys = new Set();
  }

  async init() {
    await mkdir(this.cacheDir, { recursive: true });
    await mkdir(this.tmpBaseDir, { recursive: true });
  }

  /**
   * Check if a key is cached.
   * Both media (.mp3/.mp4) and .json must exist to prevent reading partially written files.
   * @param {string} key
   * @returns {Promise<{ metadata: object } | null>}
   */
  async hasCached(key) {
    const metaPath = join(this.cacheDir, `${key}.json`);
    if (!(await fileExists(metaPath))) {
      return null;
    }

    let metadata = { title: null, thumbnail: null, duration: null };
    try {
      const raw = await readFile(metaPath, "utf-8");
      metadata = JSON.parse(raw) || metadata;
    } catch {}

    const ext = resolveExt(metadata?.ext, key);
    const mediaPath = join(this.cacheDir, `${key}.${ext}`);
    if (!(await fileExists(mediaPath))) {
      return null;
    }

    return { metadata: { ...metadata, ext } };
  }

  /**
   * Atomically save the downloaded media file and metadata:
   * 1. Move media file to ./cache/<key>.<ext> via fs.rename()
   * 2. Write ./cache/<key>.json second
   * @param {string} key
   * @param {string} localMediaPath
   * @param {object} metadata
   * @returns {Promise<void>}
   */
  async saveOutput(key, localMediaPath, metadata = {}) {
    await this.init();
    const ext =
      metadata?.ext === "mp3" || metadata?.ext === "mp4"
        ? metadata.ext
        : localMediaPath.endsWith(".mp3") || key.endsWith("_mp3")
          ? "mp3"
          : "mp4";
    const finalMediaPath = join(this.cacheDir, `${key}.${ext}`);
    const finalMetaPath = join(this.cacheDir, `${key}.json`);

    // 1. Move media file first
    await unlink(finalMediaPath).catch(() => {});
    await rename(localMediaPath, finalMediaPath);

    // 2. Write metadata JSON second
    const metaToSave = {
      title: metadata?.title ?? null,
      thumbnail: metadata?.thumbnail ?? null,
      duration: metadata?.duration ?? null,
      ext,
    };
    await writeFile(finalMetaPath, JSON.stringify(metaToSave), "utf-8");
  }

  /**
   * Return a direct read stream, size, sanitized filename, ext, and contentType for the cached file.
   * @param {string} key
   * @returns {Promise<{ stream: import("node:fs").ReadStream, size: number, filename: string, ext: string, contentType: string }>}
   */
  async getDownloadStream(key) {
    const metaPath = join(this.cacheDir, `${key}.json`);

    // Path traversal guard
    if (!resolve(metaPath).startsWith(resolve(this.cacheDir))) {
      throw new Error("Forbidden path traversal");
    }

    if (!(await fileExists(metaPath))) {
      throw new Error("File not found");
    }

    let meta = {};
    try {
      const raw = await readFile(metaPath, "utf-8");
      meta = JSON.parse(raw) || {};
    } catch {}

    const ext = resolveExt(meta?.ext, key);
    const mediaPath = join(this.cacheDir, `${key}.${ext}`);

    if (!resolve(mediaPath).startsWith(resolve(this.cacheDir))) {
      throw new Error("Forbidden path traversal");
    }

    if (!(await fileExists(mediaPath))) {
      throw new Error("File not found");
    }

    const st = await stat(mediaPath);

    const fallbackTitle = ext === "mp3" ? "audio" : "video";
    let title = fallbackTitle;
    if (meta.title) {
      const sanitized = sanitizeFilename(meta.title, fallbackTitle);
      if (sanitized) title = sanitized;
    }

    if (ext === "mp4") {
      const qMatch = key.match(/_(360|480|720|1080)$/);
      const resSuffix = qMatch ? ` (${qMatch[1]}p)` : "";
      if (resSuffix && !title.endsWith(resSuffix)) {
        title = `${title}${resSuffix}`;
      }
    }

    const stream = createReadStream(mediaPath);
    return {
      stream,
      size: st.size,
      filename: `${title}.${ext}`,
      ext,
      contentType: ext === "mp3" ? "audio/mpeg" : "video/mp4",
    };
  }

  /**
   * Check if a key is blocked / restricted.
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async isBlocked(key) {
    return this.blockedKeys.has(key);
  }

  /**
   * Background cache cleanup: remove files older than maxAgeMs (default 2 hours).
   * @param {number} maxAgeMs
   */
  async cleanOldCache(maxAgeMs = 2 * 60 * 60 * 1000) {
    const now = Date.now();
    try {
      const entries = await readdir(this.cacheDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile()) {
          if (
            entry.name.endsWith(".mp3") ||
            entry.name.endsWith(".mp4") ||
            entry.name.endsWith(".json")
          ) {
            const fullPath = join(this.cacheDir, entry.name);
            try {
              const st = await stat(fullPath);
              if (now - st.mtimeMs > maxAgeMs) {
                await unlink(fullPath);
              }
            } catch {}
          }
        }
      }
    } catch {}

    try {
      if (await fileExists(this.tmpBaseDir)) {
        const tmpEntries = await readdir(this.tmpBaseDir, { withFileTypes: true });
        for (const tmpEntry of tmpEntries) {
          const subPath = join(this.tmpBaseDir, tmpEntry.name);
          try {
            const st = await stat(subPath);
            if (now - st.mtimeMs > maxAgeMs) {
              await rm(subPath, { recursive: true, force: true });
            }
          } catch {}
        }
      }
    } catch {}
  }
}

// Default instance backed by ./cache
const defaultStorage = new LocalStorageAdapter(process.env.CACHE_DIR);
await defaultStorage.init();

// Standalone function exports matching the clean interface
export const hasCached = (key) => defaultStorage.hasCached(key);
export const saveOutput = (key, localMp4Path, metadata) =>
  defaultStorage.saveOutput(key, localMp4Path, metadata);
export const getDownloadStream = (key) => defaultStorage.getDownloadStream(key);
export const isBlocked = (key) => defaultStorage.isBlocked(key);
export const cleanOldCache = (maxAgeMs) => defaultStorage.cleanOldCache(maxAgeMs);

export { LocalStorageAdapter, defaultStorage };
export default defaultStorage;
