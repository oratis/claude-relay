// claude-relay — a transparent Anthropic (Claude) API reverse proxy for Cloud Run.
//
// Point ANTHROPIC_BASE_URL at this service and every /v1/* request (streaming
// included) is forwarded to https://api.anthropic.com. Requests bill normally
// against your real key — this is a network relay, NOT a billing hack.
//
// Why: if the machine making the calls can't reliably reach api.anthropic.com
// (a flaky VPN/proxy, a region that throttles it), GCP's egress can. The relay
// sits in the middle on infrastructure that has a stable path to Anthropic.
//
// Security — key-swap gate:
//   • The REAL Anthropic key lives only here (from Secret Manager / env). It
//     never sits on the client and is never echoed back.
//   • The client authenticates with a separate, revocable RELAY_TOKEN, sent in
//     the `x-api-key` header (which the Anthropic SDK already sends). The relay
//     verifies it, then swaps in the real key before forwarding.
//   • So the service is public but gated: without the token you get 401; with
//     it you can spend the owner's Anthropic budget (rotate the token to revoke).
//
// Zero dependencies. Node 20+.
import http from "node:http";

const UPSTREAM = process.env.UPSTREAM || "https://api.anthropic.com";
const RELAY_TOKEN = process.env.RELAY_TOKEN || "";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const PORT = Number(process.env.PORT) || 8080;

// Hop-by-hop / auth headers we replace — never forward these to the upstream.
const STRIP_REQ = new Set([
  "host", "content-length", "connection", "x-api-key", "authorization",
  // Don't forward the client's accept-encoding: let undici negotiate + auto-
  // decompress, so we forward a clean (decompressed) body downstream.
  "accept-encoding",
]);
const STRIP_RES = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

const presentedToken = (req) =>
  req.headers["x-api-key"] ||
  (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "") ||
  "";

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/" || req.url === "/health" || req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (!req.url.startsWith("/v1/")) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    if (!RELAY_TOKEN || !ANTHROPIC_API_KEY) {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("relay not configured (set RELAY_TOKEN + ANTHROPIC_API_KEY)");
      return;
    }
    if (!safeEqual(presentedToken(req), RELAY_TOKEN)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid relay token" } }));
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!STRIP_REQ.has(k.toLowerCase())) headers[k] = v;
    }
    headers["x-api-key"] = ANTHROPIC_API_KEY;
    if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";

    let upstream;
    try {
      upstream = await fetch(UPSTREAM + req.url, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "relay_upstream_error", message: String((e && e.message) || e) } }));
      return;
    }

    const respHeaders = {};
    upstream.headers.forEach((v, k) => { if (!STRIP_RES.has(k.toLowerCase())) respHeaders[k] = v; });
    res.writeHead(upstream.status, respHeaders);
    if (upstream.body) {
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // Guard against a client that hung up mid-stream (write-after-end).
        if (res.writableEnded || res.destroyed) break;
        res.write(Buffer.from(value));
      }
    }
    res.end();
  } catch {
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end("relay error");
  }
});

server.headersTimeout = 0; // long streaming turns
server.requestTimeout = 0;
server.listen(PORT, () => console.log(`claude-relay on :${PORT} → ${UPSTREAM}`));
