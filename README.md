# SSH Proxy API

> Persistente SSH-Sessions für LLMs – kein paramiko-Reinstall mehr
> Schäfer Services · Michael Schäfer

SSH Proxy API ist ein HTTP-Dienst, der persistente SSH-Sessions für
LLM-Agenten bereitstellt. Anstatt bei jedem Kommando eine neue SSH-Verbindung
aufzubauen (wie bei paramiko), öffnet der Agent einmal eine Session und führt
darüber beliebig viele Kommandos asynchron aus.

**v1.2.0 – Standalone Mode:** Der Dienst kann jetzt komplett ohne Synapse
betrieben werden. Wenn die Umgebungsvariable `SSH_PROXY_API_KEY` gesetzt ist,
wird dieser Key als Alternative zum Mind Key akzeptiert – ohne dass eine
Verifikation gegen die Synapse-API nötig ist. Wenn Synapse down ist, funktioniert
der SSH-Proxy trotzdem.

Live:
- **Standalone:** https://ssh.proxy.schaefer.zone (direkt, ohne Synapse-Gateway)
- **Via Synapse:** https://synapse.schaefer.zone/ssh/* (mit Mind-Key-Auth)

---

## Features

- **Standalone Mode (NEU v1.2.0)** – Lokaler API-Key (`SSH_PROXY_API_KEY`)
  als Alternative zum Mind Key. Auth funktioniert ohne Synapse.
- **Persistente SSH-Sessions** – eine Verbindung, viele Kommandos
- **Asynchrone Exec** – POST `/:id/exec` kehrt sofort mit `exec_id` zurück,
  Ergebnis via Polling
- **Pre-Registration** – SSH-Targets mit Credentials lokal speichern
  (`POST /targets`), dann via Name verbinden (`POST /connect`)
- **Dual Auth** – Lokaler API-Key (standalone) ODER Mind Key (via Synapse)
- **Query-Param-Auth** – Fallback für LLMs ohne Header-Support (DeepSeek
  „open"-Tool): `?key=KEY` mit Rate-Limit (60/min pro IP)
- **GET-Alternativen** – `/:id/close`, `/connect` als GET für LLMs
  ohne POST/DELETE
- **Dual Routes** – Alle Endpoints existieren sowohl als `/X` (standalone)
  als auch als `/ssh/X` (legacy, via Synapse-Gateway)
- **Auto-Cleanup** – Sessions werden nach 30 Min Inaktivität automatisch
  geschlossen, Exec-Ergebnisse nach 1 Stunde gelöscht
- **SSH-Targets-File** – `/app/data/ssh_targets.json` für persistente
  Target-Speicherung
- **Self-Documentation** – `GET /help` (HTML/Text/JSON), `GET /endpoints`
  (maschinenlesbar)
- **Docker Healthcheck** – `GET /health` (ohne Auth) für `HEALTHCHECK`

---

## Auth Modes

### Mode 1: Standalone (empfohlen für Synapse-Ausfall-Resilienz)

Setze `SSH_PROXY_API_KEY` als Umgebungsvariable:

```bash
docker run -p 12900:12900 -e SSH_PROXY_API_KEY=your-secret-key ssh-proxy-api
```

Clients authentifizieren sich mit diesem Key:

```bash
curl -H "Authorization: Bearer your-secret-key" https://ssh.proxy.schaefer.zone/sessions
```

**Vorteile:**
- Funktioniert auch, wenn Synapse down ist
- Keine externe Abhängigkeit pro Request
- Konstante Zeit-Vergleiche (Timing-Safe)

### Mode 2: Synapse-Dependent (legacy)

Wenn `SSH_PROXY_API_KEY` NICHT gesetzt ist, wird jeder Request gegen die
Synapse-API verifiziert:

```bash
curl -H "Authorization: Bearer YOUR_MIND_KEY" https://synapse.schaefer.zone/ssh/sessions
```

**Nachteil:** Bei Synapse-Ausfall ist der SSH-Proxy nicht nutzbar.

### Mode 3: Hybrid (empfohlen)

Setze `SSH_PROXY_API_KEY` UND erlaube Mind-Key-Auth. Beide Keys werden
akzeptiert – der Mind Key weiterhin gegen Synapse verifiziert, der lokale
Key ohne Synapse-Call. Das ermöglicht schrittweise Migration und
Ausfall-Resilienz.

**Auth-Logik (Reihenfolge):**
1. Extrahiere Key aus `Authorization: Bearer` Header oder `?key=` Query-Param
2. Wenn `SSH_PROXY_API_KEY` gesetzt UND der Key stimmt überein → akzeptieren (lokal)
3. Sonst: Verifikation gegen Synapse `/memory/stats`
4. Wenn Synapse 200 → akzeptieren (Mind Key)
5. Wenn Synapse 401/403 → ablehnen (Key ungültig)
6. Wenn Synapse unreachable UND `SSH_PROXY_API_KEY` gesetzt → ablehnen
   (wir haben den lokalen Key in Schritt 2 schon geprüft)
7. Wenn Synapse unreachable UND `SSH_PROXY_API_KEY` NICHT gesetzt → 503
   `auth_unavailable`

---

## Architektur

```
┌─────────────────────────────────────────────────────────┐
│  LLM-Agent (z.B. Z.ai, Claude, DeepSeek)                │
│  - POST /connect {target:"vps1"} → session_id           │
│  - POST /:id/exec {command:"..."} → exec_id             │
│  - GET /:id/exec/:exec_id → poll result                 │
│  - DELETE /:id → close                                  │
└─────────────────────────────────────────────────────────┘
        │ HTTPS Bearer (API-Key oder Mind-Key) oder ?key=
        │
        ├──────────────────────────┐
        ▼                          ▼
┌───────────────────────┐  ┌───────────────────────────┐
│  Direct (standalone)  │  │  Via Synapse gateway      │
│  ssh.proxy.schaefer.  │  │  synapse.schaefer.zone    │
│  zone (no /ssh prefix)│  │  /ssh/* (with prefix)     │
└───────────────────────┘  └───────────────────────────┘
        │                          │
        └──────────┬───────────────┘
                   ▼
┌─────────────────────────────────────────────────────────┐
│  SSH Proxy API (Node.js 22 + Fastify 5, Port 12900)    │
│  - sessions Map (session_id → {client, output, busy})   │
│  - execs Map (exec_id → {status, output, exitCode})     │
│  - targetsCache (ssh_targets.json)                      │
│  - Auth: local API key OR Synapse Mind Key              │
│  - Auto-Cleanup Intervalle (30s / 1min / 5min)          │
└─────────────────────────────────────────────────────────┘
            │                                  │
            ▼                                  ▼
┌─────────────────────┐         ┌───────────────────────────┐
│  Synapse API        │         │  SSH Target (vps1, vps2,  │
│  /memory/stats      │         │  vps3, rpi4, ...)         │
│  (optional, wenn    │         │  via ssh2 (Client)        │
│  SSH_PROXY_API_KEY  │         │                           │
│  NICHT gesetzt)     │         │                           │
└─────────────────────┘         └───────────────────────────┘
```

Ausführliche Architektur-Details siehe [documentation/architecture.md](documentation/architecture.md).

---

## Endpoints

Alle Endpoints existieren in zwei Varianten: `/X` (standalone, preferred)
und `/ssh/X` (legacy via Synapse-Gateway). Beide rufen denselben Handler auf.

| Method | Path | Auth | Beschreibung |
|--------|------|------|--------------|
| GET  | `/` | none | HTML-Landing-Page mit Anleitung |
| GET  | `/health` | none | Liveness-Check, liefert `active_sessions`, `standalone_mode`, `version` |
| GET  | `/status` | none | Redirect auf `/health` |
| GET  | `/help` | none | Hilfe-Seite (HTML/Text/JSON via `?format=`) |
| GET  | `/endpoints` | none | Maschinenlesbare Endpoint-Liste |
| POST | `/new` | Bearer | Neue SSH-Session (JSON: host, port?, username, privateKey/password. port default 22) |
| POST | `/:id/exec` | Bearer | Kommando ausführen (async, liefert exec_id) |
| GET  | `/:id/exec/:execId` | Bearer | Exec-Status und Output pollen |
| GET  | `/:id/output` | Bearer | Aktuellen Output der Session lesen |
| GET  | `/sessions` | Bearer | Aktive Sessions auflisten |
| DELETE | `/:id` | Bearer | Session schließen |
| GET  | `/:id/close` | Bearer | Session schließen (GET-Alternative) |
| POST | `/targets` | Bearer | SSH-Target registrieren (JSON: name, host, port?, username, privateKey. port default 22) |
| GET  | `/targets` | Bearer | Alle Targets auflisten (ohne Credentials) |
| GET  | `/targets/:name` | Bearer | Ein Target abfragen (ohne Credentials) |
| DELETE | `/targets/:name` | Bearer | Target löschen |
| POST | `/connect` | Bearer | Zu Target per Name verbinden |
| GET  | `/connect` | Bearer | GET-Alternative mit `?target=vps1` |

Auth-Methoden: `Authorization: Bearer <KEY>` (preferred) oder
`?key=<KEY>` (mit Rate-Limit 60/min pro IP).

Akzeptierte Keys:
- **Lokaler API-Key** (wenn `SSH_PROXY_API_KEY` gesetzt) – kein Synapse-Call
- **Mind Key** – verifiziert gegen `https://synapse.schaefer.zone/memory/stats`

---

## Quick Start

### Variante A: Standalone Mode (ohne Synapse)

#### 1. Service starten

```bash
docker run -p 12900:12900 \
  -e SSH_PROXY_API_KEY=your-secret-key \
  -v $(pwd)/data:/app/data \
  ssh-proxy-api
```

#### 2. SSH-Target registrieren (einmalig)

```bash
curl -X POST -H "Authorization: Bearer your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"name":"vps1","host":"vps1.schaefer.zone","port":22,"username":"root","privateKey":"..."}' \
  https://ssh.proxy.schaefer.zone/targets
```

#### 3. Session öffnen

```bash
curl -X POST -H "Authorization: Bearer your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"target":"vps1"}' \
  https://ssh.proxy.schaefer.zone/connect
# → {"status":"connected","session_id":"UUID","target":"vps1","host":"...","username":"..."}
```

#### 4. Kommando ausführen + Ergebnis pollen

```bash
curl -X POST -H "Authorization: Bearer your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{"command":"hostname; whoami; ls -la /root"}' \
  https://ssh.proxy.schaefer.zone/SESSION_ID/exec
# → {"status":"running","exec_id":"UUID",...}

sleep 3
curl -H "Authorization: Bearer your-secret-key" \
  https://ssh.proxy.schaefer.zone/SESSION_ID/exec/EXEC_ID
# → {"status":"completed","output":"...","exit_code":0,"duration_ms":1234}
```

#### 5. Session schließen

```bash
curl -X DELETE -H "Authorization: Bearer your-secret-key" \
  https://ssh.proxy.schaefer.zone/SESSION_ID
# → {"status":"disconnected","session_id":"UUID"}
```

### Variante B: Via Synapse (legacy mit Mind Key)

Ersetze `https://ssh.proxy.schaefer.zone/X` durch `https://synapse.schaefer.zone/ssh/X`
und `your-secret-key` durch deinen Mind Key.

### Variante C: GET-only (für LLMs ohne POST, z.B. DeepSeek „open")

```bash
open "https://ssh.proxy.schaefer.zone/connect?target=vps1&key=your-secret-key"
open "https://ssh.proxy.schaefer.zone/SESSION_ID/output?key=your-secret-key"
open "https://ssh.proxy.schaefer.zone/SESSION_ID/close?key=your-secret-key"
```

**Hinweis:** `/exec` benötigt POST (JSON-Body), daher für LLMs ohne POST-Fähigkeit
nicht direkt aufrufbar. Workaround: curl im Host-System aufrufen lassen.

---

## Wichtige Hinweise

- **privateKey muss RAW PEM mit echten Newlines sein.** Nicht base64, nicht
  `\\n`-escaped. In Python: `json.dumps({"privateKey": open("key").read()})`.
- **Pre-Registration wird empfohlen.** Anstatt `privateKey` bei jedem
  `/new` mitzugeben, einmalig per `POST /targets` speichern und dann
  via `POST /connect {target: "vps1"}` verbinden.
- **Sessions sind single-threaded.** Wenn ein Kommando läuft, liefert ein
  weiteres `/:id/exec` 409 `session_busy`. Entweder warten oder neue
  Session öffnen.
- **Auto-Cleanup nach 30 Min.** Idle Sessions werden automatisch geschlossen.
  Exec-Ergebnisse nach 1 Stunde aus dem Speicher entfernt.
- **Rate-Limit für Query-Param-Auth.** 60 Requests/min pro IP. Bei Überschreitung
  liefert der Service 429 `rate_limited`.
- **Keine Credentials in API-Responses.** `/targets`, `/targets/:name` liefern
  NIE `privateKey` oder `password` zurück, nur `auth_method: "privateKey"|"password"|"none"`.

---

## Konfiguration

```env
# Core
PORT=12900                          # Listen-Port (default 12900)
HOST=0.0.0.0                        # Listen-Host (default 0.0.0.0)
LOG_LEVEL=info                      # fastify log level (info|warn|error|fatal|silent)

# Auth (Standalone Mode)
SSH_PROXY_API_KEY=                  # Wenn gesetzt: lokaler API-Key aktiviert (standalone mode)
SYNAPSE_AUTH_URL=https://synapse.schaefer.zone/memory/stats
SYNAPSE_AUTH_TIMEOUT_MS=5000        # Timeout für Synapse-Verifikation

# Storage
SSH_TARGETS_FILE=/app/data/ssh_targets.json
```

Mind Keys werden NICHT im Dienst gespeichert. Bei jedem Request ohne
übereinstimmenden lokalen API-Key wird gegen `SYNAPSE_AUTH_URL` verifiziert.

---

## Docker

### Build & Run

```bash
docker build -t ssh-proxy-api .

# Standalone mode (recommended)
docker run -p 12900:12900 \
  -e SSH_PROXY_API_KEY=your-secret-key \
  -v $(pwd)/data:/app/data \
  ssh-proxy-api

# Synapse-dependent mode (legacy)
docker run -p 12900:12900 \
  -v $(pwd)/data:/app/data \
  ssh-proxy-api
```

### Docker Compose

```yaml
services:
  ssh-proxy:
    build: .
    ports:
      - "12900:12900"
    environment:
      - SSH_PROXY_API_KEY=${SSH_PROXY_API_KEY}   # optional, enables standalone mode
      - LOG_LEVEL=info
    volumes:
      - ./data:/app/data
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:12900/health"]
      interval: 30s
      timeout: 5s
      retries: 3
    restart: unless-stopped
```

Der Docker-Container hat einen eingebauten `HEALTHCHECK`, der alle 30s
`/health` pollt.

Details zum Deployment siehe [documentation/deployment.md](documentation/deployment.md).

---

## Tests

```bash
npm test
```

Verwendet den Node.js built-in test runner (`node:test`). 58 Tests decken ab:

- **Health & Discovery** (9 Tests): `/health`, `/status`, `/endpoints`, `/help`, `/`
- **Authentication** (10 Tests): 401 bei fehlendem/falschem Key, lokaler API-Key via Header & Query-Param, Rate-Limit
- **Targets CRUD** (12 Tests): Erstellen, Auflisten, Abfragen, Löschen, Validierung, Credential-Leak-Prävention
- **Connect/Exec/Close Lifecycle** (11 Tests): Negative Tests (non-existent target/session/exec), Mock-Session-Lifecycle
- **Legacy /ssh/ Routes** (7 Tests): Backward-Compat-Verifikation
- **Error Handling** (4 Tests): 404 Catch-All, Rate-Limit
- **Standalone Mode** (2 Tests): Funktioniert ohne Synapse, 401 statt 500 bei Synapse-Ausfall

---

## Entwicklung

Setup, Build, Tests und Coding-Stil sind in
[documentation/development.md](documentation/development.md) beschrieben.

```bash
npm install
npm start        # Startet den Server
npm test         # Führt die Tests aus
node --check server.js   # Syntax-Check
```

---

## Lizenz

Private project of Michael Schäfer. Not for redistribution.
