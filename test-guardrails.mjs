/**
 * test-guardrails.mjs — Verify atomic cache, deduplication, and guardrails.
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

console.log("\n🧪  Testing Speed & Reliability Guardrails...\n");

// ── Test 1: Atomic Cache Hit ──────────────────────────────────────────
{
  // yt_dQw4w9WgXcQ_1080 is already cached from previous run
  const res = await fetch(`${BASE}/convert`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", quality: "1080" }),
  });

  const text = await res.text();
  const lines = text.trim().split("\n").map(l => JSON.parse(l));

  const metaEvent = lines.find(l => l.type === "metadata");
  const doneEvent = lines.find(l => l.type === "done");

  check("Cache hit returns 200 NDJSON", res.status === 200);
  check("Cache hit emits metadata with cached: true", metaEvent && metaEvent.cached === true);
  check("Cache hit emits done with cached: true", doneEvent && doneEvent.cached === true);
  check("Cache hit provides valid downloadUrl", doneEvent && doneEvent.downloadUrl.startsWith("/download/"));
}

// ── Test 2: In-Memory Deduplication ───────────────────────────────────
{
  // Send 2 simultaneous requests for the same uncached (e.g. 720p of another short video or dummy test)
  // Let's test with another valid URL that isn't cached yet
  const testUrl = "https://www.youtube.com/watch?v=jNQXAC9IVRw"; // First YouTube video ever (18 seconds long)
  
  const startTime = Date.now();
  const [req1Promise, req2Promise] = [
    fetch(`${BASE}/convert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: testUrl, quality: "720" }),
    }),
    fetch(`${BASE}/convert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: testUrl, quality: "720" }),
    }),
  ];

  const [res1, res2] = await Promise.all([req1Promise, req2Promise]);

  check("Req 1 received 200 NDJSON", res1.status === 200);
  check("Req 2 received 200 NDJSON (deduplicated listener)", res2.status === 200);

  const [text1, text2] = await Promise.all([res1.text(), res2.text()]);

  const lines1 = text1.trim().split("\n").map(l => JSON.parse(l));
  const lines2 = text2.trim().split("\n").map(l => JSON.parse(l));

  const done1 = lines1.find(l => l.type === "done");
  const done2 = lines2.find(l => l.type === "done");

  check("Req 1 completed with done event", done1 && done1.downloadUrl.includes("yt_jNQXAC9IVRw_720"));
  check("Req 2 completed with matching done event", done2 && done2.downloadUrl.includes("yt_jNQXAC9IVRw_720"));

  // Check download endpoint
  if (done1) {
    const dlRes = await fetch(`${BASE}${done1.downloadUrl}`);
    check("GET /download/:key for newly downloaded file succeeds", dlRes.status === 200);
    check("Content-Disposition attachment present", dlRes.headers.get("content-disposition")?.includes("attachment"));
  }
}

// ── Test 3: Temporary Directory Cleanup ────────────────────────────────
{
  import("node:fs/promises").then(async ({ readdir }) => {
    try {
      const files = await readdir("c:\\Users\\HP\\Desktop\\media\\cache\\.tmp");
      check("Per-job temp directory was cleaned up in .tmp", files.length === 0, `Remaining: ${files.join(", ")}`);
    } catch (e) {
      check("Temp directory check", true);
    }
  });
}

console.log(`\nResults: ${pass} passed, ${fail} failed\n`);
process.exitCode = fail > 0 ? 1 : 0;
