# Staging: neue Versionen auf einem zweiten Server prüfen

Derselbe Discord-Bot ist auf dem Production-Server und auf dem Staging-Server. Auf dem VPS laufen dafür zwei Container mit demselben Token. Jeder reagiert nur auf seinen Server (`DISCORD_GUILD_ID`) und hat seinen eigenen Code-Stand. So laufen neue Funktionen zuerst nur auf Staging.

| | Production | Staging |
| --- | --- | --- |
| Discord-Anwendung und Token | dieselbe | dieselbe (aus der Live-`.env` gelesen, nicht kopiert) |
| Discord-Server | Production-Server | Staging-Server |
| Ordner | `/opt/amazon-affiliate` | `/opt/amazon-affiliate-staging` |
| Datenbank | `data/amazon.sqlite` | eigene, startet leer |
| Compose-Projekt / Image | `amazon-affiliate` / `server-test` | `amazon-affiliate-staging` / `staging` |

Discord erlaubt mehrere gleichzeitige Verbindungen desselben Bots ([Gateway-Doku](https://docs.discord.com/developers/events/gateway)). Name, Bild und Token sind gemeinsam: Eine Änderung daran betrifft beide Server.

Wichtig:

- In der Live-`.env` muss `DISCORD_GUILD_ID` gesetzt bleiben, sonst antworten auf Staging beide Container. Das Skript prüft das.
- `compose.vps.yaml` nennt fest das Live-Projekt. Staging deshalb **nur** über das Skript bedienen.
- Nach einem Absturz startet Staging höchstens dreimal neu, damit eine kaputte Testversion nicht das gemeinsame Login-Limit bei Discord aufbraucht. Nach einem VPS-Neustart: `amazon-staging start`.

## Server zuerst prüfen (liest nur)

Alles läuft nur auf dem neuen Server `vmd217487`, nichts mehr auf dem alten. Dieser Block ändert nichts und zeigt keine Zugangsdaten. Als root:

```bash
echo "Host: $(hostname -s) | SELinux: $(getenforce 2>/dev/null)"
docker --version; docker compose version
docker ps -a --filter name=amazon --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Label "com.docker.compose.project.working_dir"}}'
ls -ldZ /opt/amazon-affiliate /opt/amazon-affiliate/app/.git /opt/amazon-affiliate/data /opt/amazon-affiliate-staging /usr/local/bin/amazon-staging
LIVE=/opt/amazon-affiliate/app
OWNER=$(stat -c %U "$LIVE/.git")
echo "Besitzer: $OWNER | Server-ID gesetzt: $(grep -cE '^DISCORD_GUILD_ID=.*[0-9]{17}' /opt/amazon-affiliate/.env)"
grep '"version"' "$LIVE/package.json"
sudo -H -u "$OWNER" git -C "$LIVE" ls-remote origin claude/staging-setup claude/queue-categories
df -h /opt | tail -1; free -m | sed -n 2p
```

Erwartet: Host `vmd217487`, ein laufender Live-Container mit Pfad `/opt/amazon-affiliate/app`, `Server-ID gesetzt: 1` und zwei Branch-Zeilen von GitHub. „No such file“ bei den beiden Staging-Pfaden ist in Ordnung. Weicht etwas anderes ab, erst klären und nicht einrichten.

SELinux bleibt an. Das Datenverzeichnis bekommt über `:z` in `compose.vps.yaml` automatisch die passende Kennzeichnung.

## Einmalig einrichten

Als root:

```bash
cd /opt/amazon-affiliate/app
OWNER=$(stat -c %U .git)
sudo -H -u "$OWNER" git fetch origin claude/staging-setup &&
sudo -H -u "$OWNER" git show FETCH_HEAD:scripts/staging.sh > /tmp/amazon-staging &&
install -m 755 /tmp/amazon-staging /usr/local/bin/amazon-staging
```

```bash
amazon-staging setup
```

Das Skript fragt die Server-ID des Staging-Servers ab, zeigt den Einladungslink, baut die Version, registriert `/amazon` auf dem Staging-Server und startet den Container. Production wird dabei nicht verändert oder neu gestartet.

## Bedienen

| Befehl | Wirkung |
| --- | --- |
| `amazon-staging update` | neuesten Stand des aktuellen Branches holen und starten |
| `amazon-staging update <branch>` | anderen Branch testen |
| `amazon-staging stop` / `start` | Staging anhalten / wieder starten |
| `amazon-staging logs` / `status` | letzte Logzeilen / laufender Branch und Container |
| `amazon-staging setup` | anderen Staging-Server eintragen |

Die Staging-Datenbank bleibt bei Updates erhalten. Zum Testen in `/amazon setup` den Modus **Basic — no partner account** wählen, dann stehen in Testposts keine Affiliate-Tags. Ist eine Version auf Staging geprüft, geht sie wie gewohnt über den Live-Ordner auf Production.
