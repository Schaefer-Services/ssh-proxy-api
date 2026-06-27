# Development – SSH Proxy API

> Schäfer Services · ssh-proxy-api · Entwicklungshinweise und Workflow

## Voraussetzungen

Für die lokale Entwicklung wird Node.js 22 LTS benötigt. Das Projekt ist
bewusst schlank gehalten und hat nur drei Dependencies: `fastify`,
`@fastify/formbody` und `ssh2`. Es gibt keine Dev-Dependencies und keinen
Build-Schritt – der Server läuft direkt als ES-Modul via `node server.js`.
Als Editor empfiehlt sich VS Code mit den Erweiterungen ESLint und Prettier.
Für Tests der SSH-Verbindung kann ein lokaler SSH-Server (z.B. `openssh-server`)
oder einer der Schaefer-VPS-Server verwendet werden. Für Tests der
Mind-Key-Verifikation muss die Synapse-API erreichbar sein oder ein Mock-
Endpoint konfiguriert werden.

## Setup

Nach dem Klonen des Repos wird mit `npm install` alles installiert. Da
kein Build-Schritt nötig ist, kann der Server direkt gestartet werden:
`npm start` bzw. `node server.js`. Standardmäßig lauscht er auf
`0.0.0.0:12900`. Für lokale Tests ohne Synapse-Verifikation kann der
`authMindKey`-Aufruf in `server.js` temporär durch ein `return true;`
ersetzt werden. Die `ssh_targets.json` wird beim ersten Start automatisch
unter `/app/data/` angelegt, falls sie nicht existiert. Für Tests mit
Pre-Registration kann die Datei manuell befüllt werden.

## Build und Start

Es gibt keinen Build-Schritt. Der Start erfolgt direkt via
`node server.js`. Im Docker-Container wird `entrypoint.sh` ausgeführt,
das bei Bedarf ein `git pull` macht (falls `.git` vorhanden) und dann den
Server startet. Für Produktiv-Deployments ist der Docker-Weg
empfohlen, weil er eine saubere Trennung zwischen Host und Dienst
sicherstellt. Für lokale Entwicklung ist der direkte Node-Start
ausreichend und erlaubt schnelle Iterationen. Bei Änderungen am Code
genügt ein Neustart des Servers.

## Tests und manuelle Checks

Aktuell gibt es keine automatisierten Tests; die Validierung erfolgt manuell
über `curl`-Skripte. Vor jedem Commit sollten mindestens die folgenden
Szenarien durchgespielt werden: `GET /health` liefert 200 mit
`active_sessions`, `GET /help` liefert 200 in allen drei Formaten (HTML,
Text, JSON), `POST /ssh/new` mit gültigem privateKey liefert `connected`
und eine `session_id`, `POST /ssh/:id/exec` liefert `running` und eine
`exec_id`, `GET /ssh/:id/exec/:execId` liefert nach kurzer Wartezeit
`completed` mit `exit_code`, `GET /ssh/sessions` listet aktive Sessions,
`DELETE /ssh/:id` schließt die Session sauber. Bei Änderungen an
`authMindKey` sollte zusätzlich die Query-Param-Auth mit Rate-Limit
getestet werden.

## Coding-Stil

Code wird in JavaScript (ESM) geschrieben, nicht in TypeScript. Das ist
bewusst so gewählt, um die Deployment-Schwelle minimal zu halten und den
Dienst schnell patchen zu können. Funktionsnamen und Variablen sind englisch,
Kommentare dürfen deutsch oder englisch sein. Der gesamte Server-Code liegt
in einer einzigen Datei `server.js`, was die Navigation und das Patchen
erleichtert. Bei signifikantem Wachstum sollte eine Aufteilung in
`routes/`, `lib/` und `auth.js` erwogen werden. Neue Routen werden als
weitere Handler in `server.js` ergänzt, neue Hilfsfunktionen direkt oberhalb
der Routen, die sie verwenden.

## Neue Endpoints hinzufügen

Neue Endpoints werden in `server.js` als weitere `app.get`/`app.post`/
`app.delete`-Aufrufe ergänzt. Jeder Endpoint muss `authMindKey` aufrufen,
außer es ist ein bewusster Ausnahmefall (wie `/health` und `/help`). Bei
Endpunkten, die mit Sessions arbeiten, sollte die `sessions`-Map
durchsucht und ein 404 `session_not_found` zurückgegeben werden, falls die
Session nicht existiert. Bei Endpunkten, die mit Targets arbeiten, sollte
die `getTargets`-Funktion verwendet werden, um den Cache zu nutzen. Neue
Endpunkte sollten in der `/help`-Route und in der `/ssh/endpoints`-Route
dokumentiert werden, damit LLM-Agenten sie entdecken können. Bei
GET-Alternativen für POST/DELETE sollte der Pfad-Style konsistent gehalten
werden (z.B. `GET /ssh/:id/close` als Alternative zu `DELETE /ssh/:id`).

## Mind-Key-Verifikation

Die Mind-Key-Verifikation erfolgt zentral in `authMindKey`. Bei Änderungen
daran sollte besonders sorgfältig getestet werden, weil jeder Endpoint
darauf angewiesen ist. Die Verifikation ruft
`https://synapse.schaefer.zone/memory/stats` mit dem Mind Key als Bearer-
Header auf und wertet den HTTP-Status aus. Bei 200 ist der Key gültig, bei
401 ist er ungültig, bei anderen Status-Codes (z.B. 500) liefert der Dienst
ein 500 `auth_failed` zurück. Für lokale Tests kann die Synapse-API durch
einen Mock-Endpoint ersetzt werden, der immer 200 liefert. In der Produktion
sollte die Verifikation nicht umgangen werden, weil sie die einzige
Zugriffskontrolle ist.

## Git-Workflow

Der `main`-Branch ist immer deployable. Features werden auf `feature/<name>`
entwickelt und per Merge Request reviewed. Commit-Messages folgen Conventional
Commits (`feat:`, `fix:`, `docs:`, `refactor:`). Vor jedem Merge muss
zumindest `node server.js` lokal starten und die manuellen Checks
erfolgreich gewesen sein. Die CI-Pipeline (`schaeferms/ci-templates`-
Templates) führt Linting, Build und Docker-Push automatisch aus. Tags
folgen SemVer (`v1.0.0`, `v1.0.1`). Bei größeren Änderungen sollte der
`HELP.md` und dieser Development-Guide aktualisiert werden.

## Debugging

Bei Authentifizierungsproblemen hilft ein Blick in die Logs, die via
`docker logs ssh-proxy-api -f` oder direkt im stdout sichtbar sind. Die
Pino-Logs zeigen jeden Request mit Methode, Pfad, Status und Dauer. Bei
SSH-Verbindungsproblemen sollte der Target-Host manuell via `ssh`-CLI
getestet werden, um Netzwerk- oder Credential-Probleme auszuschließen.
Bei Rate-Limit-Problemen hilft ein Blick in die `qpRateLimit`-Map (über
Debug-Logs). Bei Memory-Problemen sollte die Anzahl aktiver Sessions und
Execs überwacht werden; die Auto-Cleanup-Mechanismen sollten regelmäßig
prüfen, ob sie korrekt funktionieren. Im Produktivsystem sollten Debug-Logs
nur kurzfristig aktiviert werden.
