/**
 * check-env.mjs — Verify that every runtime prerequisite is installed.
 *
 * Checks:
 *   1. Node.js >= 22.0.0  (24.x / 26.x LTS recommended)
 *   2. yt-dlp   on PATH
 *   3. ffmpeg   on PATH
 *   4. ffprobe  on PATH
 *
 * Zero external dependencies — uses only node:child_process and node:process.
 */

import { execFile } from "node:child_process";
import process from "node:process";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

/** Run a command and resolve with its trimmed stdout, or reject. */
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10_000 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout.trim());
    });
  });
}

/** Compare two semver strings (major.minor.patch). */
function semverGte(actual, required) {
  const a = actual.split(".").map(Number);
  const r = required.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (r[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (r[i] ?? 0)) return false;
  }
  return true; // equal
}

const isWin = process.platform === "win32";

const ok  = (msg) => console.log(`  ✅  ${msg}`);
const warn = (msg) => console.log(`  ⚠️   ${msg}`);
const fail = (msg) => console.log(`  ❌  ${msg}`);

/* ------------------------------------------------------------------ */
/*  Checks                                                            */
/* ------------------------------------------------------------------ */

let failures = 0;

console.log("\n🔍  Checking environment…\n");

/* — Node.js -------------------------------------------------------- */
const nodeVer = process.versions.node;            // e.g. "24.18.0"
const MIN_NODE = "22.0.0";
if (semverGte(nodeVer, MIN_NODE)) {
  ok(`Node.js v${nodeVer}  (>= ${MIN_NODE} required)`);
} else {
  fail(`Node.js v${nodeVer} is too old — v${MIN_NODE}+ required (24.x / 26.x LTS recommended).`);
  console.log(`        Install / upgrade:`);
  if (isWin) {
    console.log(`          winget install OpenJS.NodeJS.LTS`);
  } else {
    console.log(`          curl -fsSL https://fnm.vercel.app/install | bash`);
    console.log(`          fnm install --lts && fnm use lts-latest`);
  }
  failures++;
}

/* — yt-dlp --------------------------------------------------------- */
try {
  const ytVer = await run("yt-dlp", ["--version"]);
  ok(`yt-dlp ${ytVer}`);
  warn(
    `Tip: If YouTube downloads fail with JS-player errors, make sure you installed\n` +
    `        the full package ("yt-dlp[default]") or pass --compat-options embed-metadata.\n` +
    `        You may also need:  yt-dlp --update-to nightly`
  );
} catch {
  fail(`yt-dlp is NOT installed or not on PATH.`);
  console.log(`        Install:`);
  if (isWin) {
    console.log(`          winget install yt-dlp.yt-dlp`);
    console.log(`          — or —`);
    console.log(`          pip install "yt-dlp[default]"`);
  } else {
    console.log(`          pip install "yt-dlp[default]"`);
    console.log(`          — or (macOS) —`);
    console.log(`          brew install yt-dlp`);
  }
  failures++;
}

/* — ffmpeg --------------------------------------------------------- */
try {
  const ffVer = await run("ffmpeg", ["-version"]);
  const first = ffVer.split("\n")[0];
  ok(`ffmpeg  — ${first}`);
} catch {
  fail(`ffmpeg is NOT installed or not on PATH.`);
  console.log(`        Install:`);
  if (isWin) {
    console.log(`          winget install Gyan.FFmpeg`);
  } else {
    console.log(`          brew install ffmpeg   # macOS`);
    console.log(`          sudo apt install ffmpeg  # Debian / Ubuntu`);
  }
  failures++;
}

/* — ffprobe -------------------------------------------------------- */
try {
  const fpVer = await run("ffprobe", ["-version"]);
  const first = fpVer.split("\n")[0];
  ok(`ffprobe — ${first}`);
} catch {
  fail(`ffprobe is NOT installed or not on PATH (usually ships with ffmpeg).`);
  console.log(`        Install ffmpeg (ffprobe is bundled with it).`);
  failures++;
}

/* ------------------------------------------------------------------ */
/*  Summary                                                           */
/* ------------------------------------------------------------------ */

console.log("");
if (failures === 0) {
  console.log("🎉  All checks passed — ready to go!\n");
} else {
  console.log(`💥  ${failures} check(s) failed — fix the items above, then re-run:  npm run check\n`);
  process.exitCode = 1;
}
