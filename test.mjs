/**
 * test.mjs — Automated test suite verifying validation, cache miss, media integrity,
 * and cache-hit performance benchmarks.
 */

import { spawn, execFile } from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ROOT = import.meta.dirname;
const CACHE_DIR = join(ROOT, "cache");

// Candidate ports: check if port 3001 or 3099 is already running, otherwise spawn on 3099
const TEST_PORT = process.env.TEST_PORT ? parseInt(process.env.TEST_PORT, 10) : 3099;
const CANDIDATE_PORTS = [process.env.PORT, 3001, TEST_PORT].filter(Boolean);

let baseUrl = `http://127.0.0.1:${TEST_PORT}`;
let serverProcess = null;

const summary = [];

function recordResult(testName, passed, details = "") {
  summary.push({
    Test: testName,
    Status: passed ? "PASS" : "FAIL",
    Details: details,
  });
}

/** Check if an HTTP server is reachable on a given URL */
async function checkServer(url) {
  try {
    const res = await fetch(`${url}/convert`, {
      method: "OPTIONS",
      signal: AbortSignal.timeout(1000),
    });
    return res.status === 204 || res.status === 200 || res.status === 404;
  } catch {
    return false;
  }
}

/** Start server on test port if not already listening */
async function setupServer() {
  // Check if server is already running on any candidate port
  for (const port of CANDIDATE_PORTS) {
    const candidateUrl = `http://127.0.0.1:${port}`;
    if (await checkServer(candidateUrl)) {
      baseUrl = candidateUrl;
      console.log(`📡 Connected to existing server at ${baseUrl}\n`);
      return;
    }
  }

  // Not running; spawn on TEST_PORT
  baseUrl = `http://127.0.0.1:${TEST_PORT}`;
  console.log(`🚀 Spawning test server on ${baseUrl}...`);

  serverProcess = spawn("node", ["server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(TEST_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  serverProcess.stderr.on("data", (d) => {
    // Surface any unexpected server startup crash
    const text = d.toString().trim();
    if (text && !text.includes("Download")) {
      console.error(`[Server stderr] ${text}`);
    }
  });

  const startTime = Date.now();
  while (Date.now() - startTime < 10000) {
    if (await checkServer(baseUrl)) {
      console.log(`✅ Test server ready at ${baseUrl}\n`);
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  throw new Error(`Server failed to start on port ${TEST_PORT} within 10 seconds.`);
}

/** Tear down spawned server process if applicable */
function teardownServer() {
  if (serverProcess && !serverProcess.killed) {
    console.log("⏹ Stopping test server...");
    try {
      serverProcess.kill("SIGTERM");
    } catch {}
    serverProcess = null;
  }
}

process.on("exit", teardownServer);
process.on("SIGINT", () => {
  teardownServer();
  process.exit(1);
});
process.on("SIGTERM", () => {
  teardownServer();
  process.exit(1);
});

/** Helper to POST to /convert and read the full NDJSON stream */
async function postConvert(payload) {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/convert`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const t1 = performance.now();
    let errorData = null;
    try {
      errorData = await res.json();
    } catch {}
    return {
      status: res.status,
      errorData,
      events: [],
      elapsedMs: t1 - t0,
    };
  }

  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed));
      } catch {}
    }
  }

  if (buffer.trim()) {
    try {
      events.push(JSON.parse(buffer.trim()));
    } catch {}
  }

  const t1 = performance.now();
  return {
    status: res.status,
    events,
    elapsedMs: t1 - t0,
  };
}

/** Execute ffprobe to inspect container and stream codecs */
function probeMedia(filePath) {
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=format_name",
        "-show_entries",
        "stream=codec_type",
        "-of",
        "json",
        filePath,
      ],
      { timeout: 10000 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(stderr || err.message));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(new Error(`Failed to parse ffprobe output: ${e.message}`));
        }
      }
    );
  });
}

// ── Test Runner ───────────────────────────────────────────────────────

async function runTests() {
  console.log("=================================================================");
  console.log("            MEDIA DOWNLOADER AUTOMATED TEST SUITE               ");
  console.log("=================================================================\n");

  await setupServer();

  const TEST_VIDEO_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw"; // First YouTube video (~18s)
  const TEST_QUALITY = "720";
  const TEST_CACHE_KEY = `yt_jNQXAC9IVRw_${TEST_QUALITY}`;

  let returnedDownloadUrl = null;

  // ── Test 1: Validation test ─────────────────────────────────────────
  console.log("▶ Running Test 1: Validation (disallowed domain)...");
  try {
    const res = await postConvert({ url: "https://example.com/video", quality: "1080" });
    const passed =
      res.status === 400 &&
      Boolean(res.errorData?.error && res.errorData.error.includes("URL not allowed"));

    if (passed) {
      console.log("  ✅ Passed: Returned HTTP 400 with 'URL not allowed'.");
      recordResult("1. Validation Test", true, "HTTP 400 rejected disallowed domain");
    } else {
      console.log(`  ❌ Failed: Expected HTTP 400, received ${res.status}`);
      recordResult("1. Validation Test", false, `Status ${res.status}`);
    }
  } catch (err) {
    console.log(`  ❌ Failed with error: ${err.message}`);
    recordResult("1. Validation Test", false, err.message);
  }

  // ── Test 2: Cache-miss test ─────────────────────────────────────────
  console.log("\n▶ Running Test 2: Cache-miss test...");
  try {
    // Clear any previous cache for this video to guarantee a true cache miss
    await unlink(join(CACHE_DIR, `${TEST_CACHE_KEY}.mp4`)).catch(() => {});
    await unlink(join(CACHE_DIR, `${TEST_CACHE_KEY}.json`)).catch(() => {});

    const res = await postConvert({ url: TEST_VIDEO_URL, quality: TEST_QUALITY });

    const metaEvent = res.events.find((e) => e.type === "metadata");
    const progEvent = res.events.find((e) => e.type === "progress");
    const doneEvent = res.events.find((e) => e.type === "done");

    const hasMeta = Boolean(metaEvent && metaEvent.title);
    const hasProg = Boolean(progEvent && typeof progEvent.percent === "number");
    const hasDone = Boolean(doneEvent && doneEvent.cached === false && doneEvent.downloadUrl);

    const passed = res.status === 200 && hasMeta && hasProg && hasDone;
    const elapsedSec = (res.elapsedMs / 1000).toFixed(2);

    if (passed) {
      returnedDownloadUrl = doneEvent.downloadUrl;
      console.log(
        `  ✅ Passed: Emitted metadata, progress, and done (cached: false) in ${elapsedSec}s.`
      );
      recordResult(
        "2. Cache-Miss Test",
        true,
        `Streamed metadata, progress, done in ${elapsedSec}s`
      );
    } else {
      const reasons = [];
      if (!hasMeta) reasons.push("missing metadata event");
      if (!hasProg) reasons.push("missing progress event");
      if (!hasDone) reasons.push("missing done event with cached: false");
      console.log(`  ❌ Failed: ${reasons.join(", ")}`);
      recordResult("2. Cache-Miss Test", false, reasons.join(", "));
    }
  } catch (err) {
    console.log(`  ❌ Failed with error: ${err.message}`);
    recordResult("2. Cache-Miss Test", false, err.message);
  }

  // ── Test 3: Media integrity test ────────────────────────────────────
  console.log("\n▶ Running Test 3: Media integrity test...");
  if (!returnedDownloadUrl) {
    console.log("  ❌ Skipped: Cannot run media integrity test without downloadUrl from Test 2.");
    recordResult("3. Media Integrity", false, "Skipped due to Test 2 failure");
  } else {
    const tmpFilePath = join(tmpdir(), `test-verify-${Date.now()}.mp4`);
    try {
      const dlRes = await fetch(`${baseUrl}${returnedDownloadUrl}`);
      if (!dlRes.ok) {
        throw new Error(`Download endpoint returned HTTP ${dlRes.status}`);
      }

      const buffer = Buffer.from(await dlRes.arrayBuffer());
      await writeFile(tmpFilePath, buffer);

      const probe = await probeMedia(tmpFilePath);

      const formatName = probe.format?.format_name || "";
      const isMp4 = formatName.includes("mp4") || formatName.includes("mov");
      const streams = probe.streams || [];
      const hasVideo = streams.some((s) => s.codec_type === "video");
      const hasAudio = streams.some((s) => s.codec_type === "audio");

      const passed = isMp4 && hasVideo && hasAudio;

      if (passed) {
        console.log(
          `  ✅ Passed: ffprobe verified MP4 container (${formatName}), video stream, and audio stream.`
        );
        recordResult(
          "3. Media Integrity",
          true,
          `Verified MP4 container with valid video and audio streams (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`
        );
      } else {
        const issues = [];
        if (!isMp4) issues.push(`Unexpected format: ${formatName}`);
        if (!hasVideo) issues.push("Missing video stream");
        if (!hasAudio) issues.push("Missing audio stream");
        console.log(`  ❌ Failed: ${issues.join(", ")}`);
        recordResult("3. Media Integrity", false, issues.join(", "));
      }
    } catch (err) {
      console.log(`  ❌ Failed with error: ${err.message}`);
      recordResult("3. Media Integrity", false, err.message);
    } finally {
      await unlink(tmpFilePath).catch(() => {});
    }
  }

  // ── Test 4: Cache-hit benchmark ─────────────────────────────────────
  console.log("\n▶ Running Test 4: Cache-hit benchmark (< 100 ms)...");
  try {
    const res = await postConvert({ url: TEST_VIDEO_URL, quality: TEST_QUALITY });

    const doneEvent = res.events.find((e) => e.type === "done");
    const isCachedTrue = Boolean(doneEvent && doneEvent.cached === true);
    const under100ms = res.elapsedMs < 100;

    const passed = res.status === 200 && isCachedTrue && under100ms;

    if (passed) {
      console.log(
        `  ✅ Passed: Cache hit confirmed (cached: true) in ${res.elapsedMs.toFixed(2)} ms (< 100 ms limit).`
      );
      recordResult(
        "4. Cache-Hit Benchmark",
        true,
        `cached: true in ${res.elapsedMs.toFixed(2)} ms (< 100 ms)`
      );
    } else {
      const issues = [];
      if (!isCachedTrue) issues.push("cached was not true");
      if (!under100ms) issues.push(`Time ${res.elapsedMs.toFixed(2)} ms exceeded 100 ms limit`);
      console.log(`  ❌ Failed: ${issues.join(", ")}`);
      recordResult("4. Cache-Hit Benchmark", false, issues.join(", "));
    }
  } catch (err) {
    console.log(`  ❌ Failed with error: ${err.message}`);
    recordResult("4. Cache-Hit Benchmark", false, err.message);
  }

  // ── Test 5: Summary Table & Exit Code ───────────────────────────────
  console.log("\n=================================================================");
  console.log("                      TEST RESULTS SUMMARY                      ");
  console.log("=================================================================");
  console.table(summary);

  const allPassed = summary.length > 0 && summary.every((r) => r.Status === "PASS");

  if (allPassed) {
    console.log("🎉 ALL TESTS PASSED SUCCESSFULLY!\n");
  } else {
    console.log("💥 SOME CHECKS FAILED. See summary table above.\n");
  }

  teardownServer();
  process.exit(allPassed ? 0 : 1);
}

runTests().catch((err) => {
  console.error("\nUnexpected test suite runner error:", err);
  teardownServer();
  process.exit(1);
});
