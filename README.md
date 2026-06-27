# SSH Proxy API

> Persistente SSH-Sessions für LLMs – kein paramiko-Reinstall mehr
> Schäfer Services · Michael Schäfer

SSH Proxy API ist ein HTTP-Dienst, der persistente SSH-Sessions für
LLM-Agenten bereitstellt. Anstatt bei jedem Kommando eine neue SSH-Verbindung
aufzubauen (wie bei paramiko), öffnet der Agent einmal eine Session und führt
darüber beliebig viele Kommandos asynchron aus. Die Authentifizierung läuft
über einen Mind Key, der gegen die Synapse-API verifiziert wird. Zusätzlich
unterstützt der Dienst Pre-Registration von SSH-Targets, sodass Private Keys
nicht bei jedem Request über die Leitung gehen müssen.

Live: **https://synapse.schaefer.zone** (Pfad-Prefix `/ssh/`)

---

## Features

- **Persistente SSH-Sessions** – eine Verbindung, viele Kommandos
- **Asynchrone Exec** – POST `/ssh/:id/exec` kehrt sofort mit `exec_id` zurück,
  Ergebnis via Polling
- **Pre-Registration** – SSH-Targets mit Credentials lokal speichern
  (`POST /ssh/targets`), dann via Name verbinden (`POST /ssh/connect`)
- **Mind-Key-Auth** – Bearer-Token, verifiziert gegen Synapse-API
- **Query-Param-Auth** – Fallback für LLMs ohne Header-Support (DeepSeek
  „open"-Tool): `?key=MIND_KEY` mit Rate-Limit (60/min pro IP)
- **GET-Alternativen** – `/ssh/:id/close`, `/ssh/connect` als GET für LLMs
  ohne POST/DELETE
- **Auto-Cleanup** – Sessions werden nach 30 Min Inaktivität automatisch
  geschlossen, Exec-Ergebnisse nach 1 Stunde gelöscht
- **SSH-Targets-File** – `/app/data/ssh_targets.json` für persistente
  Target-Speicherung
- **Self-Documentation** – `GET /help` (HTML/Text/JSON), `GET /ssh/endpoints`
  (maschinenlesbar)

---

## Architektur

```
┌─────────────────────────────────────────────────────────┐
│  LLM-Agent (z.B. Z.ai, Claude, DeepSeek)                │
│  - POST /ssh/new oder /ssh/connect → session_id         │
│  - POST /ssh/:id/exec → exec_id                         │
│  - GET /ssh/:id/exec/:exec_id → poll result             │
│  - DELETE /ssh/:id → close                              │
└─────────────────────────────────────────────────────────┘
                  │ HTTPS Bearer (Mind Key) oder ?key=MIND_KEY
                  ▼
┌─────────────────────────────────────────────────────────┐
│  nginx + Let's Encrypt (TLS, Reverse Proxy)             │
│  https://synapse.schaefer.zone/ssh/*                    │
└─────────────────────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────────────────────┐
│  SSH Proxy API (Node.js 22 + Fastify 5, Port 12900)    │
│  - sessions Map (session_id → {client, output, busy})   │
│  - execs Map (exec_id → {status, output, exitCode})     │
│  - targetsCache (ssh_targets.json)                      │
│  - Auto-Cleanup Intervalle (30s / 1min / 5min)          │
└─────────────────────────────────────────────────────────┘
            │                                  │
            ▼                                  ▼
┌─────────────────────┐         ┌───────────────────────────┐
│  Synapse API        │         │  SSH Target (vps1, vps2,  │
│  /memory/stats      │         │  vps3, rpi4, ...)         │
│  (Mind-Key-Verify)  │         │  via ssh2 (Client)        │
└─────────────────────┘         └───────────────────────────┘
```

Ausführliche Architektur-Details siehe [documentation/architecture.md](documentation/architecture.md).

---

## Endpoints

| Method | Path | Auth | Beschreibung |
|--------|------|------|--------------|
| GET  | `/` | none | HTML-Landing-Page mit Anleitung |
| GET  | `/health` | none | Liveness-Check, liefert `active_sessions` |
| GET  | `/status` | none | Redirect auf `/health` |
| GET  | `/help` | none | Hilfe-Seite (HTML/Text/JSON via `?format=`) |
| GET  | `/ssh/endpoints` | Bearer | Maschinenlesbare Endpoint-Liste |
| POST | `/ssh/new` | Bearer | Neue SSH-Session (privateKey im Body) |
| POST | `/ssh/:id/exec` | Bearer | Kommando ausführen (async, liefert exec_id) |
| GET  | `/ssh/:id/exec/:execId` | Bearer | Exec-Status und Output pollen |
| GET  | `/ssh/:id/output` | Bearer | Aktuellen Output der Session lesen |
| GET  | `/ssh/sessions` | Bearer | Aktive Sessions auflisten |
| DELETE | `/ssh/:id` | Bearer | Session schließen |
| GET  | `/ssh/:id/close` | Bearer | Session schließen (GET-Alternative) |
| POST | `/ssh/targets` | Bearer | SSH-Target registrieren (Credentials lokal speichern) |
| GET  | `/ssh/targets` | Bearer | Alle Targets auflisten (ohne Credentials) |
| GET  | `/ssh/targets/:name` | Bearer | Ein Target abfragen |
| DELETE | `/ssh/targets/:name` | Bearer | Target löschen |
| POST | `/ssh/connect` | Bearer | Zu Target per Name verbinden |
| GET  | `/ssh/connect` | Bearer | GET-Alternative mit `?target=vps1` |

Auth-Methoden: `Authorization: Bearer <MIND_KEY>` (preferred) oder
`?key=<MIND_KEY>` (mit Rate-Limit 60/min pro IP).

---

## Quick Start

### 1. SSH-Target registrieren (einmalig)

```bash
curl -X POST -H "Authorization: Bearer $MIND_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"vps1","host":"vps1.schaefer.zone","port":22,"username":"root","privateKey":"..."}' \
  https://synapse.schaefer.zone/ssh/targets
```

### 2. Session öffnen

```bash
curl -X POST -H "Authorization: Bearer $MIND_KEY" \
  -H "Content-Type: application/json" \
  -d '{"target":"vps1"}' \
  https://synapse.schaefer.zone/ssh/connect
# → {"status":"connected","session_id":"UUID","target":"vps1","host":"...","username":"..."}
```

### 3. Kommando ausführen

```bash
curl -X POST -H "Authorization: Bearer $MIND_KEY" \
  -H "Content-Type: application/json" \
  -d '{"command":"hostname; whoami; ls -la /root"}' \
  https://synapse.schaefer.zone/ssh/SESSION_ID/exec
# → {"status":"running","exec_id":"UUID","session_id":"UUID","command":"..."}
```

### 4. Ergebnis pollen

```bash
sleep 3
curl -H "Authorization: Bearer $MIND_KEY" \
  https://synapse.schaefer.zone/ssh/SESSION_ID/exec/EXEC_ID
# → {"status":"completed","output":"...","exit_code":0,"duration_ms":1234}
```

### 5. Session schließen

```bash
curl -X DELETE -H "Authorization: Bearer $MIND_KEY" \
  https://synapse.schaefer.zone/ssh/SESSION_ID
# → {"status":"disconnected","session_id":"UUID"}
```

Ausführliche Hilfe siehe [HELP.md](HELP.md) oder `/help?format=text` am Service.

---

## Wichtige Hinweise

- **privateKey muss RAW PEM mit echten Newlines sein.** Nicht base64, nicht
  `\\n`-escaped. In Python: `json.dumps({"privateKey": open("key").read()})`.
- **Pre-Registration wird empfohlen.** Anstatt `privateKey` bei jedem
  `/ssh/new` mitzugeben, einmalig per `POST /ssh/targets` speichern und dann
  via `POST /ssh/connect {target: "vps1"}` verbinden.
- **Sessions sind single-threaded.** Wenn ein Kommando läuft, liefert ein
  weiteres `/ssh/:id/exec` 409 `session_busy`. Entweder warten oder neue
  Session öffnen.
- **Auto-Cleanup nach 30 Min.** Idle Sessions werden automatisch geschlossen.
  Exec-Ergebnisse nach 1 Stunde aus dem Speicher entfernt.
- **Rate-Limit für Query-Param-Auth.** 60 Requests/min pro IP. Bei Überschreitung
  liefert der Service 429 `rate_limited`.

---

## Konfiguration

```env
PORT=12900
HOST=0.0.0.0
NODE_ENV=production
SSH_TARGETS_FILE=/app/data/ssh_targets.json  # optional, Default links
```

Mind Keys werden nicht im Dienst gespeichert, sondern bei jedem Request
gegen `https://synapse.schaefer.zone/memory/stats` verifiziert.

---

## Docker

```bash
docker build -t ssh-proxy-api .
docker run -p 12900:12900 -v $(pwd)/data:/app/data ssh-proxy-api
```

Details zum Deployment siehe [documentation/deployment.md](documentation/deployment.md).

---

## Entwicklung

Setup, Build, Tests und Coding-Stil sind in
[documentation/development.md](documentation/development.md) beschrieben.

```bash
npm install
npm start
```

---

## Lizenz

Private project of Michael Schäfer. Not for redistribution.
