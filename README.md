# claude-relay

A tiny, transparent **Anthropic (Claude) API reverse proxy** you deploy to **Google Cloud Run in one command**. Point `ANTHROPIC_BASE_URL` at it and every `/v1/*` request — streaming included — is forwarded to `api.anthropic.com`. Requests bill against **your own key**, as normal.

- **~130 lines, zero dependencies** (Node's built-in `http` + `fetch`).
- **Your real Anthropic key never leaves the server** — the client authenticates with a separate, revocable token.
- **Not a "subscription billing" hack.** It doesn't spoof `anthropic-beta: claude-code`, doesn't reuse a CLI OAuth session, doesn't wrap your Max/Pro plan. It just forwards authenticated requests. ToS-clean.

## Why

Sometimes the machine making the calls **can't reliably reach `api.anthropic.com`** — a flaky VPN or local proxy, a region that throttles the endpoint, a CI runner with locked-down egress. But Google Cloud has a stable path to Anthropic. So put a dumb, fast forwarder in the middle:

```
your app  ──HTTPS──▶  claude-relay (Cloud Run)  ──▶  api.anthropic.com
   (unreliable path to Anthropic)   (reliable egress)
```

Your app talks to a `*.run.app` URL (reachable) instead of `api.anthropic.com` (not), and GCP does the last mile.

## Quick start

```bash
git clone https://github.com/oratis/claude-relay && cd claude-relay
GCP_PROJECT=your-gcp-project ANTHROPIC_API_KEY=sk-ant-... ./deploy.sh
```

That's it. `deploy.sh` stores your key + a generated `RELAY_TOKEN` in Secret Manager, deploys to Cloud Run, and prints the two lines to put in your client:

```
ANTHROPIC_BASE_URL=https://claude-relay-xxxx.run.app
ANTHROPIC_API_KEY=<RELAY_TOKEN>          # the token, not your real key
```

Works out of the box with the official SDKs (they read `ANTHROPIC_BASE_URL`) and anything that lets you set a base URL — Claude Code, LangChain, LiteLLM, `curl`.

> **Lower latency:** deploy close to you with `REGION=asia-northeast1 ./deploy.sh` (Tokyo), `asia-east2` (Hong Kong), `europe-west1`, etc. Add `MIN_INSTANCES=1` to keep one warm instance (no cold start on the first call).

## How the auth works (key-swap gate)

The service is public on the internet (so any client can reach it), but **gated**:

| | Where it lives | If it leaks |
|---|---|---|
| **Real Anthropic key** (`sk-ant-…`) | Only in Secret Manager, injected server-side, never echoed | — (it can't leak from here) |
| **`RELAY_TOKEN`** (what the client holds) | On the client, sent as `x-api-key` | Rotate it (`./deploy.sh` again) — worst case someone spends your Anthropic budget until then; they can't read the real key |

The relay checks the incoming `x-api-key` against `RELAY_TOKEN`, and only then swaps in the real key and forwards. No token → `401`. So your real key is centralized in GCP and the thing on the client is disposable.

For defense in depth, set an [Anthropic spend limit](https://console.anthropic.com/settings/limits) and keep `--max-instances` small (the deploy defaults to 3).

## What it forwards

Everything under `/v1/*`, verbatim: `messages` (streaming + non-streaming), `messages/count_tokens`, `models`, tool use, prompt caching, thinking — it's a byte pass-through except for the `x-api-key` swap. `GET /` / `/health` return `ok` for uptime checks.

## Cost

Cloud Run scales to zero by default — you pay per request + egress, which is pennies at personal volume. Anthropic usage bills against your real key as it always would. `MIN_INSTANCES=1` adds a small always-on charge (~$5–15/mo) for zero cold-start latency.

## Not what you want?

- **You want to use a Claude Max/Pro subscription from third-party tools** — that's a different (and Anthropic-discouraged) thing; this doesn't do it.
- **You just need a proxy for one `curl`** — set `HTTPS_PROXY` and move on.
- **You're on AWS/Azure** — the same ~130 lines run on Lambda/Container Apps; PRs welcome.

## License

MIT © oratis
