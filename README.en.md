# DSH AgentHint

Adds a **DeepSeek (agent-hint)** provider to **DSH 0.2.2-rc.1**, with session hints and lifecycle controls. No DSH core edits. [中文文档](README.md).

GitHub main defaults to `agentHint.wireFormat: motor`. Chat and Messages put scheduling data in the Base64URL JSON `X-Agent-Hint` header. Lifecycle requests carry `agent_hint.session_control` in the JSON body. LiteLLM must forward the header to Motor for data-plane hints. Use `agentHint.wireFormat: body` for body-only deployments or `header` for consumers that support header-based lifecycle management. Wire tests use stock DSH with a local HTTP fixture. Target gateway forwarding, engine cache operations and performance require deployment verification.

## Install

```sh
dsh plugin --profile <your-profile> add 'github:sasimoreyang-ai/dsh-agenthint#main'
```

For acceptance, pin an audited commit. Alternatively run `npm ci`, `npm run check`, `npm pack`, then install the resulting absolute tarball path with `dsh plugin --profile <your-profile> add <tarball>`.

Restart the relevant instance, select **DeepSeek (agent-hint)** and start a new session. Installation does not switch existing sessions. Requires Node `^22.19.0 || >=24`, pnpm and DSH **0.2.2-rc.1**. Built artifacts are included; this package is not published to npm registry.

## Configuration and protocols

An active `llm-deepseek` source supplies effective endpoint, models (including schema defaults), generation/transport settings and eligible credential references. Explicit settings win, including explicit localhost and `models: []`. Endpoint fallback is source → `DSH_AGENT_HINT_BASE_URL` → localhost:1025; absent models remain empty. Compatible Hint and lifecycle support is a backend requirement. `llm-pi-ai` is not inherited.

Credentials inherit only for the same full endpoint (trailing slash ignored), unless `inheritCredentials: false`. Inherited references use stock `x-api-key`; explicit `apiKeyEnv` retains Bearer behavior. Missing explicit credentials fail. Missing inherited references allow unauthenticated local coordinators; protected services can still return 401. Different control origins never receive model credentials. See [configuration inheritance](docs/endpoint-inheritance.md).

Default `transport: chat` uses `/v1/chat/completions` for both planes and preserves roles, tool-call/result IDs and reasoning history. Native images/files or unknown blocks fail explicitly; capability metadata is text-only. The host can project attachment handles to text. `transport: messages` retains the official adapter's attachment support and requires a backend that forwards Hint. See [transport](docs/transport.md).

## Lifecycle and recovery

Start rides the first ordinary request of a fresh session; bookkeeping commits after HTTP acceptance. Pause follows another session's accepted ordinary request once the previous agent is idle and its streams finish. Resume precedes a seeded/paused ordinary request or follows the first observed non-empty draft edit in the current session. Edits to restored drafts, including same-length replacements, count; further edits are quiet until the draft is cleared. Successful compaction emits compact; disposal/archive emits stop. Background purposes carry no Hint and do not change ordinary-session state.

Each connected generation makes one read-only `available` RPC probe through the stock connection, without relying on an automatically generated client Remote namespace. Success mounts an observer scoped to the current composer; disconnect/unload withdraws it. Native `beforeinput`, `paste` and `input` events trigger composing, while mounting, navigation and asynchronous draft restoration stay silent. This depends on the pinned rc.2 composer DOM markers. Missing markers, failed probes and edits preceding listener installation fall back to request-time resume; early prefetch lead time is not guaranteed. Raw RPC uses the stock `{args: ...}` envelope. The old `activated` RPC remains for compatibility but is not called by this client. Navigation alone does not trigger pause. No draft text leaves the browser.

Chat publishes usage when it has valid input and output counts and drops unusable optional counters. A complete answer can finish with usage still unknown. See [transport](docs/transport.md).

Resume prefetch has a separate advisory wait of at most two seconds. Explicit transient HTTP resume rejections can retry within the control deadline. Full-stream leases keep mutations ordered with direct and prepared dispatch. An unconfirmed pause or stop permits the next hinted turn. If compact has an unknown outcome or a cache mutation remains in flight or queued at the ordinary request's deadline, that conversation uses full history without Hint for the lifetime of this plugin instance. Set `agentHint.sessionControl.continueWithoutHint: false` to require the strict barrier for an endpoint that depends on session caching.

Quarantine is in memory and does not survive reload/restart or coordinate multiple instances. Investigate the coordinator; use a new session ID to continue rather than treating restart as proof of completion. HTTP acceptance is not KV completion or backend fencing. See [reliability](docs/reliability.md).

`agentHint.sessionControl.enabled: false` keeps static identity hints without controls/start; `agentHint.enabled: false` disables all Hint/control behavior. Backend changes require draining requests and new sessions; catalog refresh does not migrate KV.

## Evidence

Local regression uses actual stock Loader, AgentLoop, Tools, TokenMeter and BasicCompaction with fixture model HTTP. It verifies a two-step tool task, pressure compaction and compact signaling, background isolation and configuration changes. See [validation record](STANDARDIZATION.md). It does not establish real KV, model quality or performance.

Chat closes each block before normal finish and streams provisional tool names/arguments once a tool ID is available. All tool identities and complete JSON remain validated before successful completion. The stock loop never executes provisional, malformed, truncated or cancelled calls. DSH first-token time still includes host/adapter overhead; exact HTTP TTFT requires independent collection. See [stream contract fixes](docs/stream-contract-20261031.md).

Historical v0.5.x repository measurements reported about 10.7% incremental TTFT improvement over passive cache loading under 100K-prefix/HBM pressure, n=4 per scenario. The 91.9% cold-baseline reduction includes cache infrastructure benefits. Those results do not certify this candidate or promise everyday-chat gains. The plugin does not deploy models or configure memcache.

See the [2026-10-29 fix and verification notes](docs/release-correctness-20261029.md). The [2026-10-26 notes](docs/manual-review-20261026.md) describe historical rc.2 behavior.

## Hint trace

Adapter Hint tracing is enabled by default. Records go to **both** the original DSH Session log (`session.v4.jsonl`, next to the session events; one terminal record per attempt) and server stdout (every phase). The Session-log channel uses DSH 0.2.2 `appendPluginRecord`: each record is `ignorable`, never enters the model-visible surface, and travels with fork/resume.

Set `agentHint.trace.writeToSession: false` to keep stdout and the window only. See [Hint trace](docs/trace.md) for configuration, throttling and degraded paths.
