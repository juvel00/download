/**
 * smoke-test.mjs — Quick validation of all server endpoints.
 * Run while server.mjs is listening on :3001.
 */

const BASE = "http://127.0.0.1:3001";

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

async function get(path) {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, ct: res.headers.get("content-type") };
}

let pass = 0, fail = 0;

function check(label, ok) {
  if (ok) { console.log(`  ✅  ${label}`); pass++; }
  else    { console.log(`  ❌  ${label}`); fail++; }
}

console.log("\n🧪  Smoke tests\n");

// 1 — GET / (API-only mode returns 404)
{
  const r = await get("/");
  check("GET / → 404 json (API-only)", r.status === 404);
}

// 2 — Reject disallowed domain
{
  const r = await post("/convert", { url: "https://evil.com/video", quality: "1080" });
  check("Reject evil.com → 400", r.status === 400 && r.body.includes("not allowed"));
}

// 3 — Reject ftp scheme
{
  const r = await post("/convert", { url: "ftp://youtube.com/watch?v=dQw4w9WgXcQ" });
  check("Reject ftp:// → 400", r.status === 400);
}

// 4 — Reject missing url field
{
  const r = await post("/convert", { quality: "720" });
  check("Reject missing url → 400", r.status === 400 && r.body.includes("url"));
}

// 5 — Reject garbage body
{
  const res = await fetch(`${BASE}/convert`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "not-json",
  });
  check("Reject garbage JSON → 400", res.status === 400);
}

// 6 — Reject non-video YouTube URL (no v= param)
{
  const r = await post("/convert", { url: "https://www.youtube.com/channel/UC123" });
  check("Reject YT channel URL → 400", r.status === 400);
}

// 7 — Accept valid youtube.com URL (just validates, doesn't download)
{
  const r = await post("/convert", { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", quality: "720" });
  check("Accept YT watch URL → 200 ndjson", r.status === 200);
}

// Wait a moment for the yt-dlp process to start, then abort
await new Promise((r) => setTimeout(r, 500));

// 8 — Accept youtu.be short link
{
  const r = await post("/convert", { url: "https://youtu.be/dQw4w9WgXcQ", quality: "1080" });
  // might be 200 (starting download) or 409 (already in progress from test 7)
  check("Accept youtu.be → 200 or 409", r.status === 200 || r.status === 409);
}

// 9 — Accept instagram reel
{
  const r = await post("/convert", { url: "https://www.instagram.com/reel/ABC123def_-/", quality: "1080" });
  check("Accept IG reel → 200 ndjson", r.status === 200);
}

// 10 — Accept x.com tweet
{
  const r = await post("/convert", { url: "https://x.com/user/status/1234567890", quality: "720" });
  check("Accept x.com tweet → 200 ndjson", r.status === 200);
}

// 11 — Accept twitter.com tweet
{
  const r = await post("/convert", { url: "https://twitter.com/user/status/9876543210", quality: "1080" });
  check("Accept twitter.com → 200 ndjson", r.status === 200);
}

// 12 — Download 404
{
  const r = await get("/download/no_such_key");
  check("GET /download/missing → 404", r.status === 404);
}

// 13 — 405 on PUT
{
  const res = await fetch(`${BASE}/convert`, { method: "PUT" });
  check("PUT /convert → 405", res.status === 405);
}

// 14 — Default quality is 1080
{
  const r = await post("/convert", { url: "https://www.youtube.com/shorts/dQw4w9WgXcQ" });
  // Should start (200) or be in-progress (409) — either proves the URL was accepted
  check("YT shorts + default quality → accepted", r.status === 200 || r.status === 409);
}

console.log(`\n   ${pass} passed, ${fail} failed\n`);
process.exitCode = fail > 0 ? 1 : 0;
