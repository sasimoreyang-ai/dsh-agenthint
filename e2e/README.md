# Headless end-to-end verification

Proves — without a GPU, an engine, or a gateway — that the plugin emits the Hint
signal on the wire and that the terminal record reaches the DSH Session log.

A local mock records the request headers and bodies for wire assertions.

## What it does and does not cover

| Covered | Not covered |
|---|---|
| `X-Agent-Hint` shape and presence on the ordinary request | KV reuse or any speedup (needs a real engine) |
| `X-Agent-Hint` **absent** on harness-generated background work | `resume` (needs a browser composer draft) |
| Header `session.state = start` and body `session_control.type = stop` if emitted | `pause` (needs two live sessions) |
| Terminal-only trace record in `session.v4.jsonl` | `compact` (needs a compaction) |
| Record hygiene: no prompts, keys or tool arguments | Gateway transparency (needs the real gateway) |
| The turn still opens, closes and records the reply | Browser UI |

The three verbs that a one-shot headless run cannot produce are exactly the
three that depend on UI or a second session; the unit suite covers their state
machine, and `docs/trace.md` documents the triggers.

## Run it

Prerequisites on the host: `node >= 24.9` (DSH requires it), `pnpm` on `PATH`,
and a scratch `DSH_HOME` you do not mind creating.

```bash
# Run from a checkout of this plugin on Linux. The verifier uses find and zstd.
set -eu
repo=$PWD
stage=$(mktemp -d)
export DSH_HOME="$stage/home"
export MODEL_API_KEY=fixture DEEPSEEK_API_KEY=fixture
npm ci
npm run build
pkg=$(npm pack --silent --pack-destination "$stage")
cli="$repo/node_modules/.bin/dsh"
"$cli" plugin --profile headless add "$stage/$pkg"

# Write the native profile patch before the very first boot. Migration of
# legacy settings.yaml can take effect only on a later invocation.
cat >> "$DSH_HOME/profiles/headless/cordis.patch.yml" <<'YAML'
- id: llm-agent-hint
  config:
    baseURL: http://127.0.0.1:9977
    apiKeyEnv: MODEL_API_KEY
    agentHint:
      wireFormat: motor
    models:
      - id: mock-model
        name: Mock Model (AgentHint)
        contextWindow: 8192
        maxTokens: 256
- id: agent-default-model
  config:
    provider: deepseek-agent-hint
    model: mock-model
YAML

cp "$repo/e2e/mock-upstream.cjs" "$stage/"
node "$stage/mock-upstream.cjs" &
mock_pid=$!
trap 'kill "$mock_pid" 2>/dev/null || true' EXIT
"$cli" --profile headless "reply with pong"
sid=$(node -e "const fs=require('node:fs');const rows=fs.readFileSync(process.argv[1],'utf8').trim().split('\n').map(JSON.parse);console.log(rows.find(r=>r.header_hint?.session.state==='start').header_hint.session.session_id)" "$stage/captures.jsonl")
node "$repo/e2e/verify-headless.cjs" "$stage/captures.jsonl" "$DSH_HOME" "$sid"
```

`verify-headless.cjs` exits non-zero and names every failed check.

## What a passing run shows

```
decoded header.session.state = start  (ordinary request)
no X-Agent-Hint header               (title request)
body.agent_hint.session_control.type = stop  (manage request when emitted before exit)
```

and one `plugin:mindagent-dsh-llm-agent-hint/trace` event in the Session log
carrying `phase: "result"`, `ignorable: true` and no `surfaceOp`.

## Two behaviours worth knowing

**The control request sends `messages: []`.** This repository does not implement
the platform's `padControlMessages` option; it sends an empty array and relies on
the coordinator accepting a control verb without messages. A backend that
validates messages as non-empty will reject control calls — set the platform
option or pad here before pointing at such a backend.

**A control verb issued during process exit may not reach the Session log.** The
mock sees the `stop` request and stdout logs its trace, but the durable write can
lose the race against the session closing. The ordinary request's record is
unaffected. Do not read a missing `stop` record as a missing signal: check stdout
first.
