# Deployment – SSH Proxy API

> Schäfer Services · ssh-proxy-api · Docker + Synapse-Integration

## Deployment-Ziel

Der SSH Proxy API läuft als Docker-Container im Schaefer-Services-Ökosystem
und ist unter `https://synapse.schaefer.zone/ssh/*` erreichbar. Er ist
formal ein eigenständiger Dienst, wird aber über den Synapse-Reverse-Proxy
ausgeliefert, der alle `/ssh/*`-Pfade an den internen Port 12900 weiterreicht.
Diese Architektur erlaubt es LLM-Agenten, nur eine einzige Domain
(`synapse.schaefer.zone`) ansteuern zu müssen, und vereinfacht das
Auth-Management, weil der Mind Key ohnehin gegen Synapse verifiziert wird.
Das Container-Image wird aus der GitLab-Container-Registry `registry.gitlab.com/schaefer-services/ssh-proxy-api`
gezogen und läuft mit `restart: unless-stopped`.

## Voraussetzungen

Auf dem Host müssen Docker und Docker Compose installiert sein. Der
Synapse-Reverse-Proxy muss so konfiguriert sein, dass er `/ssh/*` an
`http://127.0.0.1:12900` weiterreicht. Die Synapse-API muss unter
`https://synapse.schaefer.zone/memory/stats` erreichbar sein, weil der
Dienst bei jedem Request den Mind Key dort verifiziert. Das Volume für
`/app/data` muss persistent gemountet werden, weil dort die
`ssh_targets.json` liegt. Optional kann ein eigenes `SSH_TARGETS_FILE`
gesetzt werden, falls mehrere Instanzen mit separaten Target-Stores laufen
sollen.

## Docker-Deployment

Das Dockerfile basiert auf `node:22-slim` und installiert nur das
Notwendigste: git, ca-certificates und die npm-Dependencies. Das
`/app/data`-Verzeichnis wird als Volume deklariert, der Port 12900
exposed. Der Entrypoint ist `entrypoint.sh`, der bei Bedarf ein
`git pull` macht und dann `node server.js` startet. Lokal kann das
Image gebaut und gestartet werden mit:

```bash
docker build -t ssh-proxy-api .
docker run -d --name ssh-proxy-api \
  -p 12900:12900 \
  -v $(pwd)/data:/app/data \
  --restart unless-stopped \
  ssh-proxy-api
```

Im Schaefer-Services-Swarm wird das Image über die CI-Pipeline gebaut und
in die Registry gepusht; das Deployment erfolgt über das `deploy-swarm.yml`-
Template aus `schaeferms/ci-templates`.

## Umgebungsvariablen

| Variable | Standard | Beschreibung |
|----------|----------|--------------|
| `PORT` | `12900` | Listen-Port |
| `HOST` | `0.0.0.0` | Listen-Adresse |
| `NODE_ENV` | `production` | Node-Umgebung |
| `SSH_TARGETS_FILE` | `/app/data/ssh_targets.json` | Pfad zur Target-Storage |

Mind Keys werden nicht als Umgebungsvariable gespeichert, sondern bei jedem
Request gegen die Synapse-API verifiziert. Die `ssh_targets.json` enthält die
Private Keys aller registrierten SSH-Targets und sollte mit `chmod 600`
geschützt werden.

## Health-Check

Der Endpoint `GET /health` liefert `{"status":"ok","active_sessions":<n>}`
und erfordert keine Authentifizierung. Er eignet sich für Uptime-Kuma,
Pingdom oder einfache `curl`-Checks. Die Anzahl aktiver Sessions ist ein
guter Indikator für die Auslastung des Dienstes: Wenn sie ständig hoch ist
(>20), werden Sessions nicht sauber geschlossen, und die Auto-Cleanup-
Mechanismen sollten überprüft werden. `GET /status` ist ein Alias und
liefert einen 307-Redirect auf `/health`.

## Synapse-Reverse-Proxy

Der Synapse-Reverse-Proxy muss alle `/ssh/*`-Pfade an
`http://127.0.0.1:12900` weiterreichen. Die Konfiguration erfolgt in der
nginx-Konfiguration von Synapse. Wichtig ist, dass der `Authorization`-
Header durchgereicht wird, weil der SSH Proxy API ihn für die Mind-Key-
Verifikation braucht. Bei Query-Param-Auth (`?key=MIND_KEY`) muss keine
spezielle Konfiguration erfolgen. Bei derartigen Setups sollte auch
`proxy_read_timeout` auf mindestens 60 Sekunden gesetzt werden, weil
langlaufende Exec-Aufrufe sonst vom Proxy abgebrochen werden.

## Datenbank und Backup

Die einzige zustandsbehaftete Datei ist `/app/data/ssh_targets.json`. Sie
enthält die Private Keys aller registrierten SSH-Targets und sollte
entsprechend geschützt sein. Backups sollten verschlüsselt erfolgen, am
besten via `gpg --symmetric ssh_targets.json > ssh_targets.json.gpg`. Im
Disaster-Recovery-Fall genügt es, die Datei zurückzukopieren und den
Container neu zu starten. Eine regelmäßige Synchronisation mit einem
geheimen Secret-Store (z.B. HashiCorp Vault oder git-crypt-Repo) ist
zu empfehlen, aber aktuell nicht implementiert.

## Update-Prozess

Updates erfolgen über die CI-Pipeline bei jedem Push auf `main`. Das
`master.yml`-Template aus `schaeferms/ci-templates` baut das Docker-Image
und pusht es in die Registry. Das `deploy-swarm.yml`-Template deployt das
neue Image mit Health-Check. Bei manuellen Updates genügt es,
`docker pull registry.gitlab.com/schaefer-services/ssh-proxy-api:latest`
und `docker compose up -d` auszuführen. Sessions sind flüchtig und gehen
bei jedem Update verloren; LLM-Agenten müssen neue Sessions aufbauen, was
in der Regel unproblematisch ist.

## Monitoring und Log-Zugriff

Logs sind über `docker logs ssh-proxy-api -f` verfügbar. Die Pino-Logs
sind JSON-formatiert und können mit `jq` gefiltert werden. Wichtige Events
werden geloggt: Session erstellt, Exec gestartet, Exec abgeschlossen (mit
Exit-Code), Exec fehlgeschlagen, Session bereinigt (Idle-Timeout), Target
registriert/gelöscht, Rate-Limit ausgelöst. Bei wiederholten
Authentifizierungsfehlern sollte der Mind Key des Agenten in Synapse
überprüft werden. Bei wiederholten Verbindungsfehlern zu SSH-Targets
sollten die Credentials in der `ssh_targets.json` validiert werden.
