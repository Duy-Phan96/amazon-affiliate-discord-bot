# Staging: neue Versionen auf einem Test-Server prüfen

Staging ist eine zweite, getrennte Kopie des Bots auf demselben VPS. Neue Versionen laufen zuerst dort und gehen erst danach live.

| | Live | Staging |
| --- | --- | --- |
| Ordner | `/opt/amazon-affiliate` | `/opt/amazon-affiliate-staging` |
| Discord-Anwendung und Server | die echten | eigene Test-Anwendung, eigener Test-Server |
| Datenbank | `data/amazon.sqlite` | eigene, startet leer |
| Compose-Projekt | `amazon-affiliate` | `amazon-affiliate-staging` |
| Image | `amazon-affiliate:server-test` | `amazon-affiliate:staging` |

`compose.vps.yaml` nennt fest das Live-Projekt. Staging deshalb **nur** über das Skript bedienen, nicht mit eigenen `docker compose`-Befehlen im Staging-Ordner.

## Einmalig einrichten

Voraussetzung: ein Test-Server und eine eigene Discord-Anwendung mit aktiviertem **Message Content Intent**. Als root:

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

Das Skript fragt Application ID, Server-ID und Token ab (der Token bleibt unsichtbar), zeigt den Einladungslink, baut die Version, registriert `/amazon` auf dem Test-Server und startet den Bot. IDs des Live-Bots lehnt es ab. Der Token liegt nur in `/opt/amazon-affiliate-staging/.env`, lesbar nur für root.

## Bedienen

| Befehl | Wirkung |
| --- | --- |
| `amazon-staging update` | neuesten Stand des aktuellen Branches holen und starten |
| `amazon-staging update <branch>` | anderen Branch testen |
| `amazon-staging stop` / `start` | Staging anhalten / wieder starten |
| `amazon-staging logs` / `status` | letzte Logzeilen / laufender Branch und Container |
| `amazon-staging setup` | Zugangsdaten neu eingeben |

Die Staging-Datenbank bleibt bei Updates erhalten. Zum Testen in `/amazon setup` den Modus **Basic — no partner account** wählen, dann stehen in Testposts keine Affiliate-Tags.
