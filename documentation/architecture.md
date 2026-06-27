# Architecture – SSH Proxy API

> Schäfer Services · ssh-proxy-api · Persistente SSH-Sessions für LLMs

## Überblick

Der SSH Proxy API ist ein HTTP-Dienst, der persistente SSH-Sessions für
LLM-Agenten bereitstellt. Das zentrale Design-Ziel ist es, den Overhead
wiederholter SSH-Verbindungsaufbauten zu eliminieren, der bei klassischen
paramiko-basierten Lösungen entsteht. Eine Session bleibt solange offen,
bis sie explizit geschlossen wird oder 30 Minuten inaktiv war. Über diese
Session können beliebig viele Kommandos asynchron ausgeführt werden, wobei
jedes Kommando ein `exec_id` zurückbekommt und separat gepollt werden kann.
Die Authentifizierung läuft über Mind Keys, die gegen die Synapse-API
verifiziert werden, was den Dienst nahtlos in das Schaefer-Services-Ökosystem
integriert.

```
┌─────────────────────────────────────────────────────────┐
│  LLM-Agent (Z.ai, Claude, DeepSeek, ...)                │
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

## Schichtenmodell

### HTTP-Schicht (Fastify)

Fastify 5 bildet die HTTP-Schicht. Die Authentifizierung läuft über die
zentrale Funktion `authMindKey`, die entweder den `Authorization: Bearer`-
Header oder den `?key=`-Query-Parameter ausliest und gegen
`https://synapse.schaefer.zone/memory/stats` verifiziert. Bei Query-Param-
Auth greift ein Rate-Limit von 60 Requests/min pro IP, um Missbrauch zu
verhindern. Die Routen sind in `server.js` als separate Handler definiert,
jeder mit eigener Parameter-Validierung und Fehlerbehandlung. Die
`/help`-Route liefert Selbst-Dokumentation in drei Formaten (HTML, Text,
JSON), was LLM-Agenten hilft, die API ohne externe Doku zu verstehen.

### Session- und Exec-Management

Sessions und Execs werden als In-Memory-Maps gehalten, nicht in SQLite. Das
ist bewusst so gewählt, weil Sessions per Definition flüchtig sind und ein
Persistieren keinen Mehrwert bringt. Die `sessions`-Map hält pro Session die
ssh2-`Client`-Instanz, den kumulierten Output, den letzten Aktivitäts-
Zeitstempel und einen `busy`-Flag. Die `execs`-Map hält pro Exec den
Kommando-String, den partial-Output, den Status (`running|completed|failed`),
den Exit-Code und Zeitstempel. Diese Trennung erlaubt es, mehrere Execs pro
Session zu tracken, auch wenn nur einer gleichzeitig aktiv sein kann.

### Target-Storage (ssh_targets.json)

Die Target-Storage ist eine optionale Schicht für Pre-Registration von
SSH-Zielen. Anstatt bei jedem `/ssh/new`-Call den Private Key im JSON-Body
mitzugeben, kann ein Target einmalig per `POST /ssh/targets` registriert
werden, woraufhin die Credentials in `/app/data/ssh_targets.json` (atomar
geschrieben via `.tmp` + rename) gespeichert werden. Anschließend kann per
`POST /ssh/connect {target: "vps1"}` ohne Private Key verbunden werden.
Diese Schicht reduziert das Risiko, dass Private Keys in API-Logs, Memory-
Dumps oder Request-Traces landen. Der Cache wird beim ersten Zugriff geladen
und beim Speichern aktualisiert.

## Asynchrone Exec-Architektur

Die asynchrone Exec-Architektur ist ein bewusstes Design-Decision zugunsten
von LLM-Agenten. Ein `POST /ssh/:id/exec` kehrt sofort mit `{"status":"running",
"exec_id":"..."}` zurück, ohne auf den Abschluss des Kommandos zu warten.
Das eigentliche Kommando läuft im Hintergrund und schreibt seinen Output in
den Exec-Record. Der LLM-Agent pollt dann `GET /ssh/:id/exec/:execId`, bis
der Status `completed` oder `failed` lautet. So werden HTTP-Timeouts
vermieden, die bei langlaufenden Kommandos (z.B. `apt upgrade`) sonst
 unvermeidbar wären. Der Default-Timeout für ein Kommando ist 300 Sekunden
(5 Min), konfigurierbar via `timeout`-Feld im Request-Body.

## Auto-Cleanup

Drei regelmäßige Hintergrundjobs laufen im Server-Prozess. Der erste Job
löscht alle 5 Minuten abgeschlossene Exec-Einträge, die älter als 1 Stunde
sind, aus der `execs`-Map. Der zweite Job schließt alle 60 Sekunden Sessions,
die länger als 30 Minuten inaktiv waren, und beendet die zugrundeliegende
ssh2-Verbindung sauber. Der dritte Job bereinigt die Rate-Limiter-Map für
Query-Param-Auth alle 5 Minuten. Diese Auto-Cleanup-Mechanismen verhindern,
dass der Speicher des Dienstes über Zeit vollläuft, und stellen sicher, dass
kaputte oder vergessene Sessions nicht unnötig SSH-Verbindungen offen halten.

## Sicherheits-Properties

| Property | Garant |
|----------|--------|
| Mind Key wird nicht gespeichert | Verifikation via Synapse-API bei jedem Request |
| Private Keys können vermieden werden | Pre-Registration via /ssh/targets |
| Query-Param-Auth ist rate-limited | 60 Requests/min pro IP |
| Sessions werden automatisch geschlossen | 30 Min Idle-Timeout |
| Exec-Ergebnisse werden bereinigt | 1 Std nach Completion |
| SSH-Verbindungen werden sauber beendet | `client.end()` bei Cleanup |

## Erweiterbarkeit

Neue Endpunkte werden in `server.js` als weitere Handler ergänzt. Neue
Auth-Methoden (z.B. API-Token statt Mind Key) können in `authMindKey`
als weitere Branches angelegt werden. Neue SSH-Operationen (z.B. File-Transfer
via SFTP) können über die bestehenden ssh2-Clients in den Sessions
implementiert werden. Neue Persistenz-Backends für Targets (z.B. SQLite
statt JSON) können in `loadTargets`/`saveTargets` ausgetauscht werden. Die
asynchrone Exec-Architektur erlaubt es, auch langlaufende Operationen ohne
HTTP-Timeout-Workarounds abzubilden. So bleibt das System auch bei
wachsender Funktionalität robust und erweiterbar.
