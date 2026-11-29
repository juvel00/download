/**
 * backend/server.mjs — Zero-dependency API-only video download server.
 * Uses storage.mjs for file storage, atomic caching, and streaming.
 *
 * Endpoints:
 *   OPTIONS *              → 204 No Content (CORS preflight)
 *   POST    /convert       → NDJSON stream (metadata → progress → done | error)
 *   GET     /download/:key → Cached MP4/MP3 file stream with Content-Disposition: attachment
 *
 * Built entirely on Node.js built-in modules. No external npm packages.
 */

import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { stat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import storage, {
  hasCached,
  saveOutput,
  getDownloadStream,
  isBlocked,
  cleanOldCache,
  LocalStorageAdapter,
} from "./storage.mjs";

// ── Configuration ─────────────────────────────────────────────────────
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001;
const HOST = process.env.HOST || "127.0.0.1";

/**
 * In-flight downloads map keyed by cacheKey.
 * Stores { key, jobTmpDir, listeners: Set<res>, metadata, lastPct, proc, hardTimer, killTimer, done }
 */
const inFlight = new Map();

// Guardrail constants
const HARD_TIMEOUT_MS = 180_000; // 180 seconds hard timeout on yt-dlp
const KILL_GRACE_MS = 2_000; // 2 seconds between SIGTERM and SIGKILL
const MAX_FILE_SIZE_BYTES = 250 * 1024 * 1024; // 250 MB
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // Every 30 minutes
const MAX_CACHE_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
const LONG_VIDEO_SEC = 900; // 15 minutes
const MAX_DURATION_SEC = 3600; // 60 minutes
const ALLOWED_QUALITIES = ["360", "480", "720", "1080"];
const ALLOWED_FORMATS = ["mp4", "mp3"];
const PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
const previewCache = new Map();

// Detect available JS runtime once so yt-dlp doesn't invoke multiple runtimes redundantly.
const JS_RUNTIME_ARG = await new Promise((resolve) => {
  execFile("deno", ["--version"], { timeout: 2000, windowsHide: true }, (err) => {
    resolve(err ? "node" : "deno");
  });
});

function getExtractorName(platform) {
  if (platform === "yt") return "youtube";
  if (platform === "ig") return "instagram";
  if (platform === "x") return "twitter";
  return "youtube,instagram,twitter";
}

// ── CORS Headers ──────────────────────────────────────────────────────
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ── URL parsing & allow-list ──────────────────────────────────────────

/**
 * Parse a video URL and return { platform, id } or null.
 * Strictly allows only youtube.com, youtu.be, instagram.com, x.com, twitter.com.
 */
function parseVideoUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }

  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.replace(/^(www|m|mobile)\./, "");

  /* ── YouTube ─────────────────────────────────────────────────────── */
  if (host === "youtube.com") {
    let id = u.searchParams.get("v");
    if (!id) {
      const m = u.pathname.match(/^\/(shorts|embed|v|live)\/([a-zA-Z0-9_-]{11})/);
      if (m) id = m[2];
    }
    if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) return { platform: "yt", id };
    return null;
  }
  if (host === "youtu.be") {
    const seg = u.pathname.slice(1).split(/[/?#]/)[0];
    if (seg && /^[a-zA-Z0-9_-]{11}$/.test(seg)) return { platform: "yt", id: seg };
    return null;
  }

  /* ── Instagram ───────────────────────────────────────────────────── */
  if (host === "instagram.com") {
    const m = u.pathname.match(/^\/(reel|p|reels|tv)\/([a-zA-Z0-9_-]+)/);
    if (m) return { platform: "ig", id: m[2] };
    return null;
  }

  /* ── X / Twitter ─────────────────────────────────────────────────── */
  if (host === "x.com" || host === "twitter.com") {
    const m = u.pathname.match(/\/status\/(\d+)/);
    if (m) return { platform: "x", id: m[1] };
    return null;
  }

  return null;
}

/** Deterministic, filesystem-safe cache key. */
function buildCacheKey(info, quality, format = "mp4") {
  const baseKey = `${info.platform}_${info.id}`;
  if (format === "mp3") {
    return `${baseKey}_mp3`;
  }
  return `${baseKey}_mp4_${quality}`;
}

/** Read cached metadata and verify the corresponding media file (.mp3 / .mp4) exists. */
async function readCache(key) {
  return storage.hasCached(key);
}

// ── Helpers ───────────────────────────────────────────────────────────

function parseIsoDuration(iso) {
  if (!iso || typeof iso !== "string") return null;
  const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!m) return null;
  const hrs = parseInt(m[1] || "0", 10);
  const mins = parseInt(m[2] || "0", 10);
  const secs = parseInt(m[3] || "0", 10);
  const total = hrs * 3600 + mins * 60 + secs;
  return total > 0 ? total : null;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function extractPlayerResponse(html) {
  const marker = "ytInitialPlayerResponse = ";
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let start = -1;
  for (let i = idx + marker.length; i < html.length; i++) {
    const ch = html[i];
    if (start === -1) {
      if (ch === "{") {
        start = i;
        depth = 1;
      }
      continue;
    }
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (!inStr) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function estimateSizesFromDuration(durationSec) {
  if (!durationSec || durationSec <= 0) return null;
  const qualityMbps = { "360": 0.8, "480": 1.4, "720": 2.5, "1080": 5 };
  const mp4 = {};
  for (const [q, mbps] of Object.entries(qualityMbps)) {
    mp4[q] = Math.round((durationSec * (mbps + 0.128) * 1_000_000) / 8);
  }
  return {
    mp3: Math.round((durationSec * 192_000) / 8),
    mp4,
  };
}

function extractSizesFromPlayerResponse(pr, durationSec) {
  const dur =
    durationSec ||
    (pr?.videoDetails?.lengthSeconds ? Number(pr.videoDetails.lengthSeconds) : null);
  const adaptive = pr?.streamingData?.adaptiveFormats || [];
  const muxed = pr?.streamingData?.formats || [];
  if (!adaptive.length && !muxed.length) {
    return estimateSizesFromDuration(dur);
  }

  const allAudio = adaptive.filter((f) => f.mimeType?.startsWith("audio/"));
  const bestAudio =
    allAudio
      .filter((f) => f.mimeType?.includes("mp4a"))
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    allAudio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

  const audioBytes = bestAudio?.contentLength
    ? Number(bestAudio.contentLength)
    : bestAudio?.bitrate && dur
      ? Math.round((bestAudio.bitrate * dur) / 8)
      : null;

  const allVideo = adaptive.filter((f) => f.mimeType?.startsWith("video/") && f.height);
  const fallback = estimateSizesFromDuration(dur);
  const mp4 = {};

  for (const q of ALLOWED_QUALITIES) {
    const targetH = Number(q);
    const candidates = allVideo.filter((f) => f.height <= targetH);
    const maxH = candidates.reduce((m, f) => Math.max(m, f.height), 0);
    const atMaxH = candidates.filter((f) => f.height === maxH);
    const chosen =
      atMaxH
        .filter((f) => f.mimeType?.includes("avc1"))
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
      atMaxH.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

    let bytes = null;
    if (chosen) {
      const vBytes = chosen.contentLength
        ? Number(chosen.contentLength)
        : chosen.bitrate && dur
          ? Math.round((chosen.bitrate * dur) / 8)
          : null;
      if (vBytes && audioBytes) bytes = vBytes + audioBytes;
      else if (vBytes) bytes = vBytes;
    } else {
      const m = muxed
        .filter((f) => f.height && f.height <= targetH)
        .sort((a, b) => (b.height || 0) - (a.height || 0))[0];
      if (m) {
        bytes = m.contentLength
          ? Number(m.contentLength)
          : m.bitrate && dur
            ? Math.round((m.bitrate * dur) / 8)
            : null;
      }
    }

    mp4[q] = bytes ?? fallback?.mp4?.[q] ?? null;
  }

  return {
    mp3: dur ? Math.round((dur * 192_000) / 8) : null,
    mp4,
  };
}

async function fetchYouTubeWatchInfo(videoId) {
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: { "Accept-Language": "en-US,en;q=0.9" },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const pr = extractPlayerResponse(html);

    let duration = null;
    if (pr?.videoDetails?.lengthSeconds) {
      const n = parseInt(pr.videoDetails.lengthSeconds, 10);
      if (n > 0) duration = n;
    }
    if (duration === null) {
      const lenMatch = html.match(/"lengthSeconds":"(\d+)"/);
      if (lenMatch) {
        const n = parseInt(lenMatch[1], 10);
        if (n > 0) duration = n;
      }
    }
    if (duration === null) {
      const msMatch = html.match(/"approxDurationMs":"(\d+)"/);
      if (msMatch) {
        const n = Math.round(parseInt(msMatch[1], 10) / 1000);
        if (n > 0) duration = n;
      }
    }
    if (duration === null) {
      const isoMatch = html.match(/itemprop="duration"\s+content="([^"]+)"/);
      if (isoMatch) {
        duration = parseIsoDuration(isoMatch[1]);
      }
    }

    let title = pr?.videoDetails?.title || null;
    if (!title) {
      const metaTitle = html.match(/<meta\s+name="title"\s+content="([^"]+)"/i);
      if (metaTitle?.[1]) {
        title = decodeHtmlEntities(metaTitle[1]);
      } else {
        const tagTitle = html.match(/<title>([^<]+)<\/title>/i);
        if (tagTitle?.[1]) {
          title = decodeHtmlEntities(tagTitle[1].replace(/\s*-\s*YouTube$/i, "").trim());
        }
      }
    }

    const authorMatch = html.match(/"ownerChannelName":"([^"]+)"/);
    const author = pr?.videoDetails?.author || authorMatch?.[1] || null;
    const sizes = extractSizesFromPlayerResponse(pr, duration);

    return { title, duration, author, sizes };
  } catch {
    return null;
  }
}

function setPreviewCache(cacheKey, data) {
  if (previewCache.size >= 200) {
    const firstKey = previewCache.keys().next().value;
    if (firstKey) previewCache.delete(firstKey);
  }
  const ttl = data.duration ? PREVIEW_CACHE_TTL_MS : 60_000;
  previewCache.set(cacheKey, { data, expiresAt: Date.now() + ttl });
}

function fetchYtDlpMetadata(videoUrl, platform = null, timeoutMs = 8_000) {
  return new Promise((resolve, reject) => {
    const args = [
      "--skip-download",
      "--no-playlist",
      "--no-warnings",
      "--socket-timeout", "10",
      "--js-runtimes", JS_RUNTIME_ARG,
      "--ies", getExtractorName(platform),
      "--print", "META:%(.{title,thumbnail,duration,uploader,channel})j",
      videoUrl,
    ];

    const proc = spawn("yt-dlp", args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error("Preview metadata fetch timed out."));
    }, timeoutMs);

    proc.stdout.on("data", (c) => { stdout += c.toString(); });
    proc.stderr.on("data", (c) => { stderr += c.toString(); });

    proc.on("close", (code) => {
      clearTimeout(timer);
      const lines = stdout.trim().split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith("META:")) {
          try {
            const data = JSON.parse(line.slice(5));
            return resolve(data);
          } catch {}
        }
      }
      reject(new Error(stderr.trim().split(/\r?\n/).pop() || `yt-dlp exited with code ${code}`));
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function ndjson(res, obj) {
  if (!res.writableEnded) res.write(JSON.stringify(obj) + "\n");
}

function broadcast(job, obj) {
  for (const clientRes of job.listeners) {
    ndjson(clientRes, obj);
  }
}

async function cleanupTmpDir(dirPath) {
  if (!dirPath) return;
  try {
    await rm(dirPath, { recursive: true, force: true });
  } catch {}
}

function clearJobTimers(job) {
  if (job.hardTimer) {
    clearTimeout(job.hardTimer);
    job.hardTimer = null;
  }
  if (job.killTimer) {
    clearTimeout(job.killTimer);
    job.killTimer = null;
  }
}

// ── yt-dlp single-pass download pipeline with deduplication ───────────

async function startDownloadJob(videoUrl, info, quality, initialResOrListeners, format = "mp4") {
  const isMp3 = format === "mp3";
  const key = buildCacheKey(info, quality, format);
  const jobUuid = randomUUID();
  const jobTmpDir = join(storage.tmpBaseDir, `${key}-${jobUuid}`);
  const tmpOutTemplate = isMp3
    ? join(jobTmpDir, "output.%(ext)s")
    : join(jobTmpDir, `${key}.%(ext)s`);
  const tmpMediaPath = isMp3
    ? join(jobTmpDir, "output.mp3")
    : join(jobTmpDir, `${key}.mp4`);

  await mkdir(jobTmpDir, { recursive: true });

  const matchFilter =
    !isMp3 && quality === "1080"
      ? `!is_live & duration<=?${LONG_VIDEO_SEC}`
      : `!is_live & duration<=?${MAX_DURATION_SEC}`;

  const commonArgs = [
    "--no-playlist",
    "--no-simulate",
    "--progress",
    "--newline",
    "--no-warnings",
    "--socket-timeout", "15",
    "--retries", "3",
    "--js-runtimes", JS_RUNTIME_ARG,
    "--ies", getExtractorName(info.platform),
    "--concurrent-fragments", "4",
    "--match-filter", matchFilter,
    "--max-filesize", "250M",
    "--print", "before_dl:META:%(.{title,thumbnail,duration})j",
    "--progress-template", "download:PROG:%(progress._percent_str)s",
  ];

  const args = isMp3
    ? [
        "--no-quiet",
        ...commonArgs,
        "-f", "ba/b",
        "-x",
        "--audio-format", "mp3",
        "--audio-quality", "192K",
        "-o", tmpOutTemplate,
        videoUrl,
      ]
    : [
        ...commonArgs,
        "--merge-output-format", "mp4",
        "--remux-video", "mp4",
        "-f", "bv*+ba/b",
        "-S", `res:${quality},vcodec:h264,acodec:aac,ext:mp4:m4a`,
        "-o", tmpOutTemplate,
        videoUrl,
      ];

  const listeners =
    initialResOrListeners instanceof Set
      ? initialResOrListeners
      : new Set([initialResOrListeners]);

  const job = {
    key,
    jobTmpDir,
    listeners,
    metadata: null,
    lastPct: -3,
    statusMessage: null,
    extractAudioSent: false,
    proc: null,
    hardTimer: null,
    killTimer: null,
    done: false,
  };

  inFlight.set(key, job);

  // Initial listener disconnect handlers
  for (const clientRes of listeners) {
    clientRes.on("close", () => {
      handleListenerDisconnect(job, clientRes);
    });
  }

  // Spawn yt-dlp
  const proc = spawn("yt-dlp", args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  job.proc = proc;

  // 180-second hard timeout guardrail
  job.hardTimer = setTimeout(() => {
    if (job.done) return;
    job.done = true;
    clearJobTimers(job);

    broadcast(job, {
      type: "error",
      message: "Download timed out after 180 seconds.",
    });

    for (const clientRes of job.listeners) {
      clientRes.end();
    }

    inFlight.delete(key);

    if (proc && !proc.killed) {
      try { proc.kill("SIGTERM"); } catch {}
      job.killTimer = setTimeout(() => {
        try {
          if (proc && !proc.killed) proc.kill("SIGKILL");
        } catch {}
      }, KILL_GRACE_MS);
      if (job.killTimer.unref) job.killTimer.unref();
    }

    cleanupTmpDir(jobTmpDir);
  }, HARD_TIMEOUT_MS);
  if (job.hardTimer.unref) job.hardTimer.unref();

  let errLines = "";
  let stdoutRem = "";
  let stderrRem = "";

  function handleLine(line) {
    line = line.trim();
    if (!line) return;

    // Metadata (--print before_dl:META:...) → stdout
    if (line.startsWith("META:")) {
      try {
        const m = JSON.parse(line.slice(5));
        job.metadata = {
          type: "metadata",
          title: m.title ?? null,
          thumbnail: m.thumbnail ?? null,
          duration: m.duration ?? null,
        };
        broadcast(job, job.metadata);
      } catch {}
      return;
    }

    // Progress (--progress-template download:PROG:...)
    if (line.startsWith("PROG:")) {
      const n = parseFloat(line.slice(5));
      if (!Number.isNaN(n) && (n - job.lastPct >= 3 || (n >= 100 && job.lastPct < 100))) {
        job.lastPct = Math.round(n * 10) / 10;
        broadcast(job, { type: "progress", percent: job.lastPct });
      }
      return;
    }

    // Audio extraction status during MP3 post-processing
    if (isMp3 && !job.extractAudioSent && line.includes("[ExtractAudio]")) {
      job.extractAudioSent = true;
      job.statusMessage = "Converting audio to MP3...";
      broadcast(job, {
        type: "status",
        message: job.statusMessage,
      });
    }
  }

  function drainLines(buf, chunk, cb) {
    buf += chunk;
    const parts = buf.split(/\r?\n/);
    buf = parts.pop();
    for (const l of parts) cb(l);
    return buf;
  }

  proc.stdout.on("data", (c) => {
    stdoutRem = drainLines(stdoutRem, c.toString(), handleLine);
  });

  proc.stderr.on("data", (c) => {
    const text = c.toString();
    errLines += text;
    stderrRem = drainLines(stderrRem, text, handleLine);
  });

  proc.on("close", async (code) => {
    if (job.done) return;
    job.done = true;
    clearJobTimers(job);

    // Drain any remaining buffered text
    if (stdoutRem.trim()) handleLine(stdoutRem);
    if (stderrRem.trim()) handleLine(stderrRem);

    try {
      if (code !== 0) {
        const lastErr = errLines.trim().split(/\r?\n/).filter(Boolean).pop();
        throw new Error(lastErr || `yt-dlp exited with code ${code}`);
      }

      // Verify the resulting media file exists and is under 250 MB
      let mediaExists = false;
      let mediaSize = 0;
      try {
        const st = await stat(tmpMediaPath);
        mediaExists = true;
        mediaSize = st.size;
      } catch {
        mediaExists = false;
      }

      if (!mediaExists || mediaSize === 0) {
        // Skipped by match-filter
        if (!isMp3 && quality === "1080") {
          inFlight.delete(key);
          await cleanupTmpDir(jobTmpDir);

          broadcast(job, {
            type: "quality_adjusted",
            requested: "1080",
            actual: "720",
            message: "Video is over 15 minutes — capped at 720p for fast download.",
          });

          // Automatically run or hit cache for the 720p job (with duration<=?3600)
          const key720 = buildCacheKey(info, "720", "mp4");

          // 1. Check if 720p is cached
          const cached720 = await readCache(key720);
          if (cached720) {
            const meta = cached720.metadata || {};
            broadcast(job, {
              type: "metadata",
              title: meta.title ?? null,
              thumbnail: meta.thumbnail ?? null,
              duration: meta.duration ?? null,
              cached: true,
            });
            broadcast(job, {
              type: "done",
              downloadUrl: `/download/${key720}`,
              cached: true,
              format: "mp4",
              quality: "720",
            });
            for (const clientRes of job.listeners) {
              clientRes.end();
            }
            return;
          }

          // 2. Check if 720p is already in-flight
          if (inFlight.has(key720)) {
            const running720 = inFlight.get(key720);
            for (const clientRes of job.listeners) {
              running720.listeners.add(clientRes);
              if (running720.metadata) {
                ndjson(clientRes, running720.metadata);
              }
              if (running720.lastPct >= 0) {
                ndjson(clientRes, { type: "progress", percent: running720.lastPct });
              }
              if (running720.statusMessage) {
                ndjson(clientRes, { type: "status", message: running720.statusMessage });
              }
              clientRes.on("close", () => {
                handleListenerDisconnect(running720, clientRes);
              });
            }
            return;
          }

          // 3. Start 720p download job with current listeners
          await startDownloadJob(videoUrl, info, "720", job.listeners, "mp4");
          return;
        }

        // MP3 or 720p/lower MP4 skipped by duration<=?3600 or is_live
        throw new Error("Live streams and videos over 60 minutes are not supported.");
      }

      if (mediaSize > MAX_FILE_SIZE_BYTES) {
        throw new Error(
          `${isMp3 ? "Audio" : "Video"} file size (${(mediaSize / (1024 * 1024)).toFixed(1)} MB) exceeds 250 MB limit.`
        );
      }

      // Save output atomically via storage adapter
      await storage.saveOutput(key, tmpMediaPath, {
        ...(job.metadata || {}),
        ext: format,
      });

      // Broadcast completion
      broadcast(
        job,
        isMp3
          ? {
              type: "done",
              downloadUrl: `/download/${key}`,
              cached: false,
              format: "mp3",
            }
          : {
              type: "done",
              downloadUrl: `/download/${key}`,
              cached: false,
              format: "mp4",
              quality,
            }
      );
    } catch (err) {
      broadcast(job, {
        type: "error",
        message: err.message,
      });
    } finally {
      inFlight.delete(key);
      for (const clientRes of job.listeners) {
        clientRes.end();
      }
      await cleanupTmpDir(jobTmpDir);
    }
  });

  proc.on("error", async (err) => {
    if (job.done) return;
    job.done = true;
    clearJobTimers(job);

    try {
      broadcast(job, {
        type: "error",
        message: `Failed to start yt-dlp: ${err.message}`,
      });
    } finally {
      inFlight.delete(key);
      for (const clientRes of job.listeners) {
        clientRes.end();
      }
      await cleanupTmpDir(jobTmpDir);
    }
  });
}

function handleListenerDisconnect(job, res) {
  job.listeners.delete(res);
  if (job.listeners.size === 0 && !job.done) {
    job.done = true;
    clearJobTimers(job);
    inFlight.delete(job.key);

    if (job.proc && !job.proc.killed) {
      try { job.proc.kill("SIGTERM"); } catch {}
      job.killTimer = setTimeout(() => {
        try {
          if (job.proc && !job.proc.killed) job.proc.kill("SIGKILL");
        } catch {}
      }, KILL_GRACE_MS);
      if (job.killTimer.unref) job.killTimer.unref();
    }

    cleanupTmpDir(job.jobTmpDir);
  }
}

// ── Background Cache Cleanup Guardrail ────────────────────────────────

const cacheCleanupInterval = setInterval(() => {
  storage.cleanOldCache(MAX_CACHE_AGE_MS).catch(() => {});
}, CLEANUP_INTERVAL_MS);
cacheCleanupInterval.unref();

storage.cleanOldCache(MAX_CACHE_AGE_MS).catch(() => {});

// ── HTTP Server ───────────────────────────────────────────────────────

const server = createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(reqUrl.pathname);

  /* ── CORS Preflight (OPTIONS) ──────────────────────────────────── */
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  /* ── POST /preview ─────────────────────────────────────────────── */
  if (pathname === "/preview") {
    if (req.method !== "POST") {
      return sendJson(res, 405, { error: "Method not allowed." });
    }

    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) req.destroy();
    });

    req.on("end", async () => {
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON." });
      }

      const { url: videoUrl } = payload;
      if (!videoUrl || typeof videoUrl !== "string") {
        return sendJson(res, 400, { error: "Missing or invalid 'url'." });
      }

      const info = parseVideoUrl(videoUrl);
      if (!info) {
        return sendJson(res, 400, {
          error:
            "URL not allowed. Supported: youtube.com, youtu.be, instagram.com, x.com, twitter.com.",
        });
      }

      const candidateKeys = [
        ...ALLOWED_QUALITIES.map((q) => buildCacheKey(info, q, "mp4")),
        buildCacheKey(info, null, "mp3"),
      ];

      const previewKey = `${info.platform}_${info.id}`;
      const memPreview = previewCache.get(previewKey);

      // 1. Check existing cached metadata first for instant response
      for (const key of candidateKeys) {
        const cached = await readCache(key);
        if (cached?.metadata?.title) {
          const cachedDur = cached.metadata.duration ?? memPreview?.data?.duration ?? null;
          return sendJson(res, 200, {
            title: cached.metadata.title,
            thumbnail: cached.metadata.thumbnail ?? null,
            duration: cachedDur,
            sizes: memPreview?.data?.sizes ?? estimateSizesFromDuration(cachedDur),
            platform: info.platform,
            cached: true,
          });
        }
      }

      // 2. Check running in-flight jobs
      for (const key of candidateKeys) {
        if (inFlight.has(key)) {
          const job = inFlight.get(key);
          if (job.metadata?.title) {
            const jobDur = job.metadata.duration ?? memPreview?.data?.duration ?? null;
            return sendJson(res, 200, {
              title: job.metadata.title,
              thumbnail: job.metadata.thumbnail ?? null,
              duration: jobDur,
              sizes: memPreview?.data?.sizes ?? estimateSizesFromDuration(jobDur),
              platform: info.platform,
              cached: false,
            });
          }
        }
      }

      // 2b. Check in-memory preview cache
      if (memPreview && memPreview.expiresAt > Date.now()) {
        return sendJson(res, 200, memPreview.data);
      }

      // 3. Fast parallel oEmbed + watch HTML path for YouTube (returns title, duration, and per-format sizes)
      if (info.platform === "yt") {
        const [oembedRes, watchInfo] = await Promise.all([
          fetch(
            `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${info.id}&format=json`,
            { signal: AbortSignal.timeout(2500) }
          )
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
          fetchYouTubeWatchInfo(info.id),
        ]);

        let title = oembedRes?.title || watchInfo?.title || null;
        let thumbnail =
          oembedRes?.thumbnail_url ||
          `https://i.ytimg.com/vi/${info.id}/hqdefault.jpg`;
        let duration = watchInfo?.duration ?? null;
        let author = oembedRes?.author_name || watchInfo?.author || null;
        let sizes = watchInfo?.sizes ?? null;

        // Fall back to yt-dlp metadata only if watch HTML didn't yield duration
        if (duration === null) {
          try {
            const ytMeta = await fetchYtDlpMetadata(videoUrl, "yt", 4_000);
            title = title || ytMeta.title || null;
            thumbnail = ytMeta.thumbnail || thumbnail;
            duration = ytMeta.duration ?? null;
            author = author || ytMeta.uploader || ytMeta.channel || null;
            if (!sizes && duration) {
              sizes = estimateSizesFromDuration(duration);
            }
          } catch {}
        }

        const result = {
          title: title || "YouTube Video",
          thumbnail,
          duration,
          sizes,
          author,
          platform: "yt",
          cached: false,
        };
        setPreviewCache(previewKey, result);
        return sendJson(res, 200, result);
      }

      // 4. Instagram / X / Other
      try {
        const meta = await fetchYtDlpMetadata(videoUrl, info.platform);
        const duration = meta.duration ?? null;
        const result = {
          title: meta.title || (info.platform === "ig" ? "Instagram Reel" : "X Video"),
          thumbnail: meta.thumbnail ?? null,
          duration,
          sizes: estimateSizesFromDuration(duration),
          author: meta.uploader || meta.channel || null,
          platform: info.platform,
          cached: false,
        };
        setPreviewCache(previewKey, result);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 500, {
          error: err.message || "Failed to retrieve video preview.",
        });
      }
    });
    return;
  }

  /* ── POST /convert ─────────────────────────────────────────────── */
  if (pathname === "/convert") {
    if (req.method !== "POST") {
      return sendJson(res, 405, { error: "Method not allowed." });
    }

    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) req.destroy();
    });

    req.on("end", async () => {
      // 1. Parse JSON body
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON." });
      }

      const { url: videoUrl, quality: rawQ, format: rawFormat } = payload;
      let format = "mp4";
      if (
        rawFormat !== undefined &&
        rawFormat !== null &&
        String(rawFormat).trim() !== ""
      ) {
        const normalizedFormat = String(rawFormat).trim().toLowerCase();
        if (!ALLOWED_FORMATS.includes(normalizedFormat)) {
          return sendJson(res, 400, {
            error: "Invalid format. Supported: mp4, mp3.",
          });
        }
        format = normalizedFormat;
      }
      const quality = ALLOWED_QUALITIES.includes(String(rawQ)) ? String(rawQ) : "720";

      if (!videoUrl || typeof videoUrl !== "string") {
        return sendJson(res, 400, { error: "Missing or invalid 'url'." });
      }

      // 2. Validate against allow-list
      const info = parseVideoUrl(videoUrl);
      if (!info) {
        return sendJson(res, 400, {
          error:
            "URL not allowed. Supported: youtube.com, youtu.be, instagram.com, x.com, twitter.com.",
        });
      }

      const key = buildCacheKey(info, quality, format);

      // Check if blocked
      if (await storage.isBlocked(key)) {
        return sendJson(res, 403, { error: "Content blocked." });
      }

      // 3. Atomic cache hit check via storage
      const cached = await readCache(key);
      if (cached) {
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson",
          "Cache-Control": "no-cache",
          ...CORS_HEADERS,
        });
        res.flushHeaders();

        const meta = cached.metadata || {};

        ndjson(res, {
          type: "metadata",
          title: meta.title ?? null,
          thumbnail: meta.thumbnail ?? null,
          duration: meta.duration ?? null,
          cached: true,
        });

        ndjson(
          res,
          format === "mp3"
            ? {
                type: "done",
                downloadUrl: `/download/${key}`,
                cached: true,
                format: "mp3",
              }
            : {
                type: "done",
                downloadUrl: `/download/${key}`,
                cached: true,
                format: "mp4",
                quality,
              }
        );

        res.end();
        return;
      }

      // 4. In-memory deduplication: attach to running in-flight job if one exists
      if (inFlight.has(key)) {
        const job = inFlight.get(key);

        res.writeHead(200, {
          "Content-Type": "application/x-ndjson",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          ...CORS_HEADERS,
        });
        res.flushHeaders();

        job.listeners.add(res);

        // Catch up with already received metadata & progress
        if (job.metadata) {
          ndjson(res, job.metadata);
        }
        if (job.lastPct >= 0) {
          ndjson(res, { type: "progress", percent: job.lastPct });
        }
        if (job.statusMessage) {
          ndjson(res, { type: "status", message: job.statusMessage });
        }

        res.on("close", () => {
          handleListenerDisconnect(job, res);
        });
        return;
      }

      // 5. Begin new in-flight download job
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        ...CORS_HEADERS,
      });
      res.flushHeaders();

      await startDownloadJob(videoUrl, info, quality, res, format);
    });
    return;
  }

  /* ── GET /download/:key ────────────────────────────────────────── */
  const dlMatch = pathname.match(/^\/download\/([a-zA-Z0-9_-]+)$/);
  if (dlMatch) {
    if (req.method !== "GET") {
      return sendJson(res, 405, { error: "Method not allowed." });
    }

    const key = dlMatch[1];

    if (await storage.isBlocked(key)) {
      return sendJson(res, 403, { error: "Content blocked." });
    }

    try {
      const {
        stream,
        size,
        filename,
        ext: streamExt,
        contentType,
      } = await storage.getDownloadStream(key);
      const cached = streamExt ? null : await readCache(key);
      const ext =
        streamExt ||
        cached?.metadata?.ext ||
        (filename.endsWith(".mp3") ? "mp3" : "mp4");
      const suffix = `.${ext}`;
      let safeName = filename.endsWith(suffix)
        ? filename.slice(0, -suffix.length)
        : filename;

      if (ext === "mp4") {
        const qMatch = key.match(/_(360|480|720|1080)$/);
        const resSuffix = qMatch ? ` (${qMatch[1]}p)` : "";
        if (resSuffix && !safeName.endsWith(resSuffix)) {
          safeName = `${safeName}${resSuffix}`;
        }
      }

      const mimeType = contentType || (ext === "mp3" ? "audio/mpeg" : "video/mp4");
      const ascii = safeName.replace(/[^\x20-\x7e]/g, "_");
      const utf8 = encodeURIComponent(safeName);

      res.writeHead(200, {
        "Content-Type": mimeType,
        "Content-Length": size,
        "Content-Disposition": `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${utf8}.${ext}`,
        ...CORS_HEADERS,
      });
      stream.pipe(res);
    } catch {
      sendJson(res, 404, { error: "File not found." });
    }
    return;
  }

  /* ── API-Only: Any other route returns 404 JSON ────────────────── */
  sendJson(res, 404, { error: "Not found." });
});

// ── Start ─────────────────────────────────────────────────────────────

server.listen(PORT, HOST, () => {
  console.log(`\n🚀  Media Downloader API running at http://${HOST}:${PORT}\n`);
});

// Graceful shutdown — kill any active yt-dlp children
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
function shutdown() {
  console.log("\n⏹  Shutting down…");
  clearInterval(cacheCleanupInterval);
  for (const job of inFlight.values()) {
    if (job.proc && !job.proc.killed) {
      try { job.proc.kill("SIGTERM"); } catch {}
    }
  }
  server.close(() => process.exit(0));
}

// Re-export storage methods and server
export {
  server,
  parseVideoUrl,
  buildCacheKey,
  readCache,
  inFlight,
  storage,
  hasCached,
  saveOutput,
  getDownloadStream,
  isBlocked,
  cleanOldCache,
  LocalStorageAdapter,
  LONG_VIDEO_SEC,
  MAX_DURATION_SEC,
  ALLOWED_QUALITIES,
  ALLOWED_FORMATS,
  fetchYtDlpMetadata,
};
export const isCached = (key) => storage.hasCached(key).then(Boolean);
