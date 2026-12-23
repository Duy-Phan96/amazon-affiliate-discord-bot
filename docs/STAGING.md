# Staging: neue Versionen mit einem Testbot prüfen

Neue Versionen laufen zuerst als eigener Testbot auf dem Staging-Server und gehen erst danach auf Production. Der echte Bot läuft dabei normal weiter.

| | Production | Staging |
| --- | --- | --- |
| Discord-Anwendung und Token | echter Bot | eigener Testbot |
| Discord-Server | Production-Server | Staging-Server |
| Ordner | `/opt/amazon-affiliate` | `/opt/amazon-affiliate-staging` |
| Datenbank | `data/amazon.sqlite` | eigene, startet leer |
| Compose-Projekt / Image | `amazon-affiliate` / `server-test` | `amazon-affiliate-staging` / `staging` |

Wichtig:

- Testbot und echter Bot dürfen **nie denselben Token** nutzen. Das Skript bricht sonst ab, auch bei `update` und `start`.
- Alles läuft nur auf dem neuen Server `vmd217487`, nichts mehr auf dem alten.
- `compose.vps.yaml` nennt fest das Live-Projekt. Staging deshalb **nur** über das Skript bedienen.
- Der Token des Testbots steht nur in `/opt/amazon-affiliate-staging/.env`, lesbar nur für root.
- Nach einem Absturz startet der Testbot höchstens dreimal neu. Nach einem Neustart des Servers: `amazon-staging start`.
- SELinux bleibt an. Das Datenverzeichnis bekommt über `:z` in `compose.vps.yaml` automatisch die passende Kennzeichnung.

## 1. Testbot in Discord anlegen

1. [Developer Portal](https://discord.com/developers/applications) öffnen, **New Application** klicken, Namen vergeben, **Create** klicken.
2. Unter **General Information** die **Application ID** kopieren.
3. Unter **Bot** den **Message Content Intent** einschalten und **Save Changes** klicken.
4. Dort **Reset Token** klicken und den Token kopieren. Er kommt nur auf den Server, nie in Chat oder GitHub.
5. In Discord mit Entwicklermodus (Benutzereinstellungen → Erweitert) Rechtsklick auf den Staging-Server → **Server-ID kopieren**.

Ist der echte Bot noch auf dem Staging-Server, dort entfernen. Sonst kann `/amazon` doppelt erscheinen.

## 2. Server prüfen (nur lesen)

Als root. Der Block ändert nichts und zeigt keine Zugangsdaten:

```bash
echo "Host: $(hostname -s) | SELinux: $(getenforce 2>/dev/null)"
docker --version; docker compose version
docker ps -a --filter name=amazon --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Label "com.docker.compose.project.working_dir"}}'
LIVE=/opt/amazon-affiliate/app
OWNER=$(stat -c %U "$LIVE/.git")
echo "Besitzer: $OWNER"; grep '"version"' "$LIVE/package.json"
ls -ldZ /opt/amazon-affiliate-staging /usr/local/bin/amazon-staging
sudo -H -u "$OWNER" git -C "$LIVE" ls-remote origin claude/staging-setup claude/queue-categories
df -h /opt | tail -1; free -m | sed -n 2p
```

Erwartet: Host `vmd217487`, ein laufender Live-Container mit Pfad `/opt/amazon-affiliate/app` und zwei Branch-Zeilen von GitHub. „No such file“ bei den beiden Staging-Pfaden ist in Ordnung. Weicht etwas anderes ab, erst klären und nicht einrichten.

## 3. Einrichten (ändert etwas)

Installiert das Skript. In der Live-Installation ändert sich nur Gits Abruf-Vermerk, nicht der Code:

```bash
cd /opt/amazon-affiliate/app
OWNER=$(stat -c %U .git)
sudo -H -u "$OWNER" git fetch origin claude/staging-setup &&
sudo -H -u "$OWNER" git show FETCH_HEAD:scripts/staging.sh > /tmp/amazon-staging &&
install -m 755 /tmp/amazon-staging /usr/local/bin/amazon-staging
```

Legt `/opt/amazon-affiliate-staging` und den Testbot-Container an:

```bash
amazon-staging setup
```

Die beiden IDs sind nicht geheim und können direkt mitgegeben werden: `amazon-staging setup <Application ID> <Server-ID>`. Dann fehlt nur noch der Token.

Das Skript fragt Application ID, Server-ID und Token ab, zeigt den Einladungslink, baut die Version, registriert `/amazon` auf dem Staging-Server und startet den Testbot. Der echte Bot wird nicht verändert oder neu gestartet.

## Bedienen

| Befehl | Wirkung | |
| --- | --- | --- |
| `amazon-staging update` | neuesten Stand des aktuellen Branches holen und starten | ändert nur Staging |
| `amazon-staging update <branch>` | anderen Branch testen | ändert nur Staging |
| `amazon-staging stop` / `start` | Testbot anhalten / starten | ändert nur Staging |
| `amazon-staging setup` | Zugangsdaten neu eingeben | ändert nur Staging |
| `amazon-staging logs` / `status` | letzte Logzeilen / Branch und Container | nur lesen |

Die Staging-Datenbank bleibt bei Updates erhalten. Zum Testen in `/amazon setup` den Modus **Basic — no partner account** wählen, dann stehen in Testposts keine Affiliate-Tags.
