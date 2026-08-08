# claude-relay

**Reach the Claude API from a network that throttles or blocks it — by bouncing every request through Google Cloud Run.**

A transparent, ~120-line Anthropic API reverse proxy. One command to deploy. Your real key stays server-side in Secret Manager; the client holds a separate, revocable token.

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![dependencies: 0](https://img.shields.io/badge/dependencies-0-success.svg)](./package.json)
[![~120 LOC](https://img.shields.io/badge/code-~120%20LOC-informational.svg)](./index.mjs)
[![deploy: Cloud Run](https://img.shields.io/badge/deploy-Cloud%20Run-4285F4.svg?logo=googlecloud&logoColor=white)](https://cloud.google.com/run)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#not-what-you-want)

```
your app  ──HTTPS──▶  claude-relay (Cloud Run)  ──▶  api.anthropic.com
  (unreliable path to Anthropic)      (reliable egress)
```

---

## Why this exists

Sometimes the machine making the calls simply **can't reliably reach `api.anthropic.com`** — a flaky VPN or corporate proxy, a region that throttles the endpoint, a CI runner with locked-down egress. Google Cloud, meanwhile, has a stable path to Anthropic. So put a dumb, fast forwarder in the middle: your app talks to a `*.run.app` URL it *can* reach, and GCP does the last mile. Point `ANTHROPIC_BASE_URL` at the relay and every `/v1/*` request — streaming included — reaches Claude and bills against **your own key**, exactly as before.

This is a **network relay, not a billing hack.** It doesn't spoof `anthropic-beta` headers, doesn't reuse a CLI OAuth session, doesn't wrap a Max/Pro plan. It forwards authenticated requests. ToS-clean.

## Quick start

`claude-relay` isn't an npm package — you deploy it straight from the repo:

```bash
git clone https://github.com/oratis/claude-relay && cd claude-relay
GCP_PROJECT=your-gcp-project ANTHROPIC_API_KEY=sk-ant-... ./deploy.sh
```

That's the whole thing. `deploy.sh` is idempotent and:

1. Stores your real key **and** an auto-generated `RELAY_TOKEN` in **Secret Manager**.
2. Grants the Cloud Run runtime service account read access to both secrets.
3. Deploys to Cloud Run (`--source .`, scales to zero, `timeout=3600` for long streams).
4. Prints the exact two lines to drop into your client:

```
ANTHROPIC_BASE_URL=https://claude-relay-xxxx.run.app
ANTHROPIC_API_KEY=<RELAY_TOKEN>          # the token, NOT your real key
```

Works out of the box with the official SDKs (they read `ANTHROPIC_BASE_URL`) and anything that lets you set a base URL — Claude Code, LangChain, LiteLLM, `curl`.

> **Lower latency:** deploy close to you — `REGION=asia-northeast1 ./deploy.sh` (Tokyo), `asia-east2` (Hong Kong), `europe-west1`, etc. Add `MIN_INSTANCES=1` to keep one instance warm and skip cold-start latency on the first call.

## Direct vs. relay

| Approach | Reaches Claude from a blocked/throttled network? | Where your real key lives | Setup |
|---|---|---|---|
| Direct to `api.anthropic.com` | ❌ That's the problem | On every client | — |
| Consumer VPN | ⚠️ Sometimes, flaky, per-machine | On every client | Per machine |
| `HTTPS_PROXY` to some box | ⚠️ You now run and secure that box | On every client | Manual |
| **claude-relay on Cloud Run** | ✅ Yes — GCP's egress | **Only in Secret Manager**, server-side | **One command** |

## How the auth works (key-swap gate)

The service is public on the internet (so any client can reach it) but **gated** by a token swap:

| | Where it lives | If it leaks |
|---|---|---|
| **Real Anthropic key** (`sk-ant-…`) | Only in Secret Manager, injected server-side, never echoed back | It can't leak from here — the relay never returns it |
| **`RELAY_TOKEN`** (what the client holds) | On the client, sent as `x-api-key` | Rotate it (`./deploy.sh` again). Worst case, someone spends your Anthropic budget until you do — they still can't read the real key |

The relay compares the incoming `x-api-key` against `RELAY_TOKEN` in **constant time**, and only then swaps in the real key and forwards. No token → `401`. Unconfigured → `503`. Your real credential is centralized in GCP; the thing on the client is disposable. For defense in depth, set an [Anthropic spend limit](https://console.anthropic.com/settings/limits) and keep `--max-instances` small (the deploy defaults to `3`).

## How it works

The entire proxy is [~120 lines of `index.mjs`](./index.mjs) using nothing but Node's built-in `http` and global `fetch` — **zero dependencies**. Per request it:

1. Answers `GET /`, `/health`, `/healthz` with `ok` for uptime checks; returns `404` for anything outside `/v1/*`.
2. Verifies the presented token (`x-api-key`, or a `Bearer` `authorization`) against `RELAY_TOKEN` with a constant-time compare.
3. Strips hop-by-hop and auth headers, swaps in the real `x-api-key` from the environment, and defaults `anthropic-version: 2023-06-01` if the client didn't send one.
4. `fetch`es the upstream and **streams the response body back chunk-by-chunk**, so token-by-token SSE works and a client that hangs up mid-stream won't crash the relay.
5. Disables server timeouts (`headersTimeout = requestTimeout = 0`) so long thinking/streaming turns aren't cut off; surfaces upstream failures as a clean `502`.

Aside from the key swap and header hygiene, it's a byte-for-byte pass-through.

## What it forwards

Everything under `/v1/*`, verbatim: `messages` (streaming **and** non-streaming), `messages/count_tokens`, `models`, tool use, prompt caching, extended thinking. The smoke test `deploy.sh` prints at the end:

```bash
curl -sS "$URL/v1/messages" \
  -H "x-api-key: $RELAY_TOKEN" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{"model":"claude-sonnet-4-6","max_tokens":16,"messages":[{"role":"user","content":"say hi"}]}'
```

## Cost

Cloud Run scales to zero by default — you pay per request + egress, which is pennies at personal volume. Anthropic usage bills against your real key as it always would. `MIN_INSTANCES=1` adds a small always-on charge for zero cold-start latency.

## Not what you want?

Honesty up front so you don't waste a deploy:

- **You want to drive a Claude Max/Pro subscription from third-party tools** — that's a different (and Anthropic-discouraged) thing; this doesn't do it.
- **You just need a proxy for one `curl`** — set `HTTPS_PROXY` and move on.
- **You're on AWS/Azure** — the same ~120 lines run on Lambda / Container Apps. PRs welcome.

## Star & contribute

If this got you a reliable path to Claude, **[star the repo](https://github.com/oratis/claude-relay)** so others behind the same bad network can find it, and **[open an issue](https://github.com/oratis/claude-relay/issues)** with what broke or what you'd add.

> **Related:** letting Claude Code run Bash unattended? Pair this with [**claude-code-safety-hooks**](https://github.com/oratis/claude-code-safety-hooks) — drop-in guardrails that block force-pushes, lint commit messages, and gate deploys, in one command.

## License

MIT © oratis
