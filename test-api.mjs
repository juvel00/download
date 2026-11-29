/**
 * test-api.mjs — Verify API-only behavior and CORS headers.
 */

const BASE = "http://127.0.0.1:3001";

let pass = 0, fail = 0;

function check(label, condition, details = "") {
  if (condition) {
    console.log(`  ✅  ${label}`);
    pass++;
  } else {
    console.log(`  ❌  ${label} ${details}`);
    fail++;
  }
}

console.log("\n🧪  Testing API-only endpoints and CORS headers...\n");

// Test 1: OPTIONS preflight returns 204 and CORS headers
{
  const res = await fetch(`${BASE}/convert`, {
    method: "OPTIONS",
    headers: {
      "Origin": "http://localhost:3000",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "Content-Type",
    },
  });
  const allowOrigin = res.headers.get("access-control-allow-origin");
  const allowMethods = res.headers.get("access-control-allow-methods");
  const allowHeaders = res.headers.get("access-control-allow-headers");

  check("OPTIONS /convert returns status 204", res.status === 204);
  check("OPTIONS returns Access-Control-Allow-Origin: *", allowOrigin === "*");
  check("OPTIONS returns Access-Control-Allow-Methods containing GET, POST, OPTIONS", 
    allowMethods && allowMethods.includes("GET") && allowMethods.includes("POST") && allowMethods.includes("OPTIONS"));
  check("OPTIONS returns Access-Control-Allow-Headers: Content-Type", allowHeaders === "Content-Type");
}

// Test 2: GET / returns 404 (API-only, no HTML served)
{
  const res = await fetch(`${BASE}/`);
  const body = await res.json().catch(() => ({}));
  check("GET / returns 404 JSON (API-only)", res.status === 404 && body.error === "Not found.");
  check("GET / 404 has CORS header", res.headers.get("access-control-allow-origin") === "*");
}

// Test 3: POST /convert with disallowed URL returns 400 JSON with CORS
{
  const res = await fetch(`${BASE}/convert`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://evil.com/video" }),
  });
  const body = await res.json().catch(() => ({}));
  check("POST /convert disallowed domain returns 400", res.status === 400 && body.error.includes("URL not allowed"));
  check("POST /convert 400 has CORS header", res.headers.get("access-control-allow-origin") === "*");
}

// Test 4: POST /convert with cache hit returns relative downloadUrl and CORS
{
  const res = await fetch(`${BASE}/convert`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", quality: "1080" }),
  });
  const text = await res.text();
  const lines = text.trim().split("\n").map(l => JSON.parse(l));
  const doneEvent = lines.find(l => l.type === "done");

  check("POST /convert returns 200 NDJSON", res.status === 200 && res.headers.get("content-type").includes("ndjson"));
  check("POST /convert has CORS header", res.headers.get("access-control-allow-origin") === "*");
  check("POST /convert done event has relative downloadUrl '/download/<key>'", 
    doneEvent && doneEvent.downloadUrl.startsWith("/download/yt_dQw4w9WgXcQ_1080"));
}

// Test 5: GET /download/:key streams MP4 directly with Content-Disposition: attachment and CORS
{
  const res = await fetch(`${BASE}/download/yt_dQw4w9WgXcQ_1080`);
  const cd = res.headers.get("content-disposition");
  const ct = res.headers.get("content-type");
  const cl = res.headers.get("content-length");
  const ao = res.headers.get("access-control-allow-origin");

  check("GET /download/:key returns 200", res.status === 200);
  check("GET /download/:key has Content-Type: video/mp4", ct === "video/mp4");
  check("GET /download/:key has Content-Disposition: attachment", cd && cd.startsWith("attachment"));
  check("GET /download/:key has Content-Length", Boolean(cl && parseInt(cl, 10) > 0));
  check("GET /download/:key has CORS header", ao === "*");
}

console.log(`\nResults: ${pass} passed, ${fail} failed\n`);
process.exitCode = fail > 0 ? 1 : 0;
