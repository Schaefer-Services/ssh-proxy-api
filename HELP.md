# SSH Proxy API - Help

Persistent SSH sessions for LLMs. Works standalone (with `SSH_PROXY_API_KEY`)
or via Synapse gateway.

## Auth Modes

### Standalone (recommended)

Set `SSH_PROXY_API_KEY` env var on the server. Clients authenticate with that key:

```
Authorization: Bearer <SSH_PROXY_API_KEY>
```

No Synapse call needed. Works even if Synapse is down.

### Synapse-dependent (legacy)

If `SSH_PROXY_API_KEY` is NOT set, every request is verified against Synapse:

```
Authorization: Bearer <MIND_KEY>
```

Get your Mind Key at https://synapse.schaefer.zone.

### Hybrid (best of both)

Set `SSH_PROXY_API_KEY` AND allow Mind Key auth. Both keys are accepted.

## Important Notes

⚠️ **privateKey must be a RAW PEM string with real newlines.**
- NOT base64-encoded
- NOT `\\n`-escaped in JSON
- Use `json.dumps()` in Python to properly serialize

⚠️ **Both `/X` and `/ssh/X` paths work.** Examples:
- `/targets` and `/ssh/targets`
- `/connect` and `/ssh/connect`
- `/:id/exec` and `/ssh/:id/exec`

## Quick Start (Standalone Mode, 4 Steps)

### 1. Start the service

```bash
docker run -p 12900:12900 \
  -e SSH_PROXY_API_KEY=your-secret-key \
  -v $(pwd)/data:/app/data \
  ssh-proxy-api
```

### 2. Register SSH target (one-time)

```bash
curl -X POST -H "Authorization: Bearer your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"name":"vps1","host":"vps1.schaefer.zone","port":22,"username":"root","privateKey":"..."}' \
  https://ssh.proxy.schaefer.zone/targets

# Response: {"status":"created","target":"vps1","host":"...","username":"..."}
```

### 3. Connect by target name

```bash
curl -X POST -H "Authorization: Bearer your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"target":"vps1"}' \
  https://ssh.proxy.schaefer.zone/connect

# Response: {"status":"connected","session_id":"UUID","target":"vps1","host":"...","username":"..."}
```

### 4. Execute commands and poll results

```bash
# Start command (returns immediately with exec_id)
curl -X POST -H "Authorization: Bearer your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"command":"hostname; whoami; ls -la /root"}' \
  https://ssh.proxy.schaefer.zone/SESSION_ID/exec

# Poll result (no need to wait, but ok to sleep 1-2s)
sleep 3
curl -H "Authorization: Bearer your-secret-key" \
  https://ssh.proxy.schaefer.zone/SESSION_ID/exec/EXEC_ID

# Response: {"status":"completed","output":"...","exit_code":0,"duration_ms":1234}
```

### 5. Close session

```bash
curl -X DELETE -H "Authorization: Bearer your-secret-key" \
  https://ssh.proxy.schaefer.zone/SESSION_ID

# OR via GET (for open-tool LLMs):
curl "https://ssh.proxy.schaefer.zone/SESSION_ID/close?key=your-secret-key"
```

## API Endpoints

All paths also work with `/ssh/` prefix (legacy, for Synapse gateway).

> **v1.3.0:** Every parameter-bearing endpoint accepts BOTH POST (JSON body)
> AND GET (query params). POST preferred for curl, GET required for DeepSeek
> open tool.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET  | `/` | none | HTML landing page |
| GET  | `/health` | none | Liveness check (Docker healthcheck) |
| GET  | `/status` | none | Redirect to `/health` |
| GET  | `/help` | none | This documentation (HTML/Text/JSON) |
| GET  | `/endpoints` | none | Machine-readable endpoint list |
| POST | `/new` | Bearer | Create SSH session (JSON body: host, port?, username, privateKey/password) |
| GET  | `/new` | Bearer | **(v1.3.0)** Same via GET (`?host=&port=&username=&privateKey=&key=`) |
| POST | `/:id/exec` | Bearer | Execute command (JSON body: command, timeout?) |
| GET  | `/:id/exec` | Bearer | **(v1.3.0)** Same via GET (`?command=&timeout=&key=`) |
| GET  | `/:id/exec/:execId` | Bearer | Poll exec status and output |
| GET  | `/:id/output` | Bearer | Get session output buffer |
| GET  | `/sessions` | Bearer | List active sessions |
| DELETE | `/:id` | Bearer | Close session |
| GET  | `/:id/close` | Bearer | Close session via GET (alternative to DELETE) |
| POST | `/targets` | Bearer | Register SSH target (JSON body: name, host, port?, username, privateKey) |
| GET  | `/targets/create` | Bearer | **(v1.3.0)** Same via GET (`?name=&host=&port=&username=&privateKey=&key=`) |
| GET  | `/targets` | Bearer | List all targets (no credentials exposed) |
| GET  | `/targets/:name` | Bearer | Get one target (no credentials exposed) |
| DELETE | `/targets/:name` | Bearer | Delete target |
| GET  | `/targets/:name/delete` | Bearer | **(v1.3.0)** Delete target via GET (alternative to DELETE) |
| POST | `/connect` | Bearer | Connect by target name (JSON body: {target}) |
| GET  | `/connect` | Bearer | GET alternative (`?target=vps1&key=...`) |

## Authentication

Every request (except `/health`, `/endpoints`, `/help`, `/`) requires:

```
Authorization: Bearer <KEY>
```

Or use query param: `?key=<KEY>` (fallback for open-tool-only LLMs, rate-limited 60/min)

**Accepted keys:**
- **Local API key** (if `SSH_PROXY_API_KEY` env var is set on the server) — no Synapse call
- **Mind Key** — verified against https://synapse.schaefer.zone/memory/stats

## POST /targets - Body

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | ✅ | Target name (`[a-zA-Z0-9_-]`, max 64 chars) |
| `host` | string | ✅ | Hostname or IP |
| `port` | number | ❌ (default 22) | SSH port |
| `username` | string | ✅ | SSH username |
| `privateKey` | string | ✅* | **RAW PEM** private key (with real newlines) |
| `password` | string | ✅* | Password auth (alternative to privateKey) |

*Provide either `privateKey` OR `password`.

> **GET alternative (v1.3.0):** `/targets/create?name=&host=&port=&username=&privateKey=&key=`
> (works, but privateKey in URLs is ugly — POST preferred for curl)

## POST /connect - Body

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `target` | string | ✅ | Name of pre-registered target |

> **GET alternative:** `/connect?target=vps1&key=...`

## POST /:id/exec - Body

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `command` | string | ✅ | Bash command to execute |
| `timeout` | number | ❌ (default 300) | Timeout in seconds |

> **GET alternative (v1.3.0):** `/:id/exec?command=...&timeout=...&key=...`

## Common Errors

### "Cannot parse privateKey: Unsupported key format"
You sent `privateKey` as base64. Send it as **RAW PEM string**.

### "All configured authentication methods failed"
Your `privateKey` is malformed or wrong. Make sure newlines are real.

### "session_not_found"
Session ID is wrong or session already closed (30 min idle timeout).

### "invalid_mind_key"
Key is neither the configured local API key nor a valid Mind Key.

### "auth_unavailable"
Synapse is unreachable AND `SSH_PROXY_API_KEY` is not set. Set the env var
to enable standalone mode.

### "target_not_found"
No target registered with that name. Register via `POST /targets`.

### "session_busy"
A command is already running on this session. Poll `GET /:id/exec/:execId`
for results, or open a new session.

## Typical Workflow

### Standalone Mode with curl (recommended)

1. Set `SSH_PROXY_API_KEY` env var on the server
2. `POST /targets` `{name, host, username, privateKey}` → register target (one-time)
3. `POST /connect` `{target:"vps1"}` → get session_id
4. `POST /SESSION_ID/exec` `{command:"..."}` → get exec_id
5. `GET /SESSION_ID/exec/EXEC_ID` → poll results
6. `DELETE /SESSION_ID` → cleanup

### Open-Tool Workflow (DeepSeek etc., GET-only)

Since **v1.3.0**, every parameter-bearing endpoint accepts GET with query params.
Only the initial target registration needs curl (POST /targets) because privateKey
is too large for URLs.

0. `POST /targets` with curl (one-time — privateKey too large for URL)
1. `GET /connect?target=vps1&key=KEY` → get session_id
2. `GET /SESSION_ID/exec?command=hostname&key=KEY` → start command, get exec_id
3. `GET /SESSION_ID/exec/EXEC_ID?key=KEY` → poll results
4. `GET /SESSION_ID/close?key=KEY` → cleanup
5. `GET /targets/vps1/delete?key=KEY` → delete target if no longer needed

## Tip

💡 Reuse the same session for multiple commands. Don't create a new session per command.
💡 Prefer `/targets` + `/connect` over `/new` — keeps privateKey out of every request.

## Alternative Formats

This help page is also available as:
- `/help` (default) - HTML page
- `/help?format=text` - Plain text (LLM-friendly)
- `/help?format=json` - JSON (machine-readable)
- `/endpoints` - Compact endpoint list (JSON or `?format=text`)
