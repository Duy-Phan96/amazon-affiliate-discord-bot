# Release: getestete Version live schalten

`amazon-release` bringt genau die Version auf Production, die gerade auf Staging läuft. Es übernimmt das fertige Image des Testbots, baut also nichts neu. Nur nach Duys ausdrücklicher Freigabe.

Alles als root auf `vmd217487`. Das Skript zeigt keine Zugangsdaten.

## 1. Skript installieren (ändert etwas: legt nur den Befehl an)

```bash
cd /opt/amazon-affiliate/app
OWNER=$(stat -c %U .git)
sudo -H -u "$OWNER" git fetch origin claude/staging-setup &&
sudo -H -u "$OWNER" git show FETCH_HEAD:scripts/release.sh > /tmp/amazon-release &&
install -m 755 /tmp/amazon-release /usr/local/bin/amazon-release
```

## 2. Prüfen (nur lesen)

```bash
amazon-release check <Commit>
```

Zeigt alte und neue Version und endet mit `ALLES BEREIT`. Bricht ab, wenn

- es der falsche Server ist oder einer der beiden Bots nicht läuft,
- auf Staging ein anderer Stand liegt als der freigegebene,
- im Live- oder Staging-Ordner Dateien von Hand geändert wurden,
- die Version Datenbank, `/amazon`-Befehle oder `compose.vps.yaml` ändert. Dann braucht das Release eine eigene Anleitung.

## 3. Live schalten (ändert etwas: Production)

```bash
amazon-release deploy <Commit>
```

1. Prüft alles aus Schritt 2 noch einmal.
2. Hält den echten Bot an und sichert die Datenbank nach `/opt/amazon-affiliate/backups/<Zeit>-vor-<Version>`.
3. Startet die neue Version und wartet auf `bot_ready`.
4. Kommt kein `bot_ready`, startet es die alte Version von selbst wieder.

## 4. Zurück zur alten Version (ändert etwas: Production)

```bash
amazon-release rollback
```

Startet das Image von vor dem letzten Release. Die Datenbank bleibt, wie sie ist, damit keine Posts verloren gehen oder doppelt erscheinen. Das geht, weil `deploy` keine Versionen mit geänderter Datenbank zulässt. Die Sicherung ist nur für den Fall gedacht, dass Daten beschädigt sind.
