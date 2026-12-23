#!/usr/bin/env bash
# Puts the version that was tested on staging live, with backup and way back.
# See docs/RELEASE.md. Uses the image staging already runs, so nothing is built
# and no dependency can differ from the tested version.
set -euo pipefail

LIVE_DIR="${LIVE_DIR:-/opt/amazon-affiliate}"
STAGING_DIR="${STAGING_DIR:-/opt/amazon-affiliate-staging}"
EXPECTED_HOST="${EXPECTED_HOST:-vmd217487}"
READY_TRIES="${READY_TRIES:-30}"
APP="$LIVE_DIR/app"
STAGING_APP="$STAGING_DIR/app"
BACKUPS="$LIVE_DIR/backups"
LAST="$BACKUPS/last-release"
LIVE_IMAGE="amazon-affiliate:server-test"
STAGING_PROJECT="amazon-affiliate-staging"

say() { printf '\n%s\n' "$*"; }
die() { printf '\nSTOPP: %s\n' "$*" >&2; exit 1; }

compose() { docker compose --project-directory "$APP" --env-file "$LIVE_DIR/.env" -f "$APP/compose.vps.yaml" "$@"; }

# Root only reads as the folder owner, because Git refuses foreign folders.
live_git() { sudo -H -u "$OWNER" git -C "$APP" "$@"; }
staging_git() { sudo -H -u "$STAGING_OWNER" git -C "$STAGING_APP" "$@"; }

image_version() {
  docker run --rm --network none --entrypoint node "$1" -p "require('/app/package.json').version"
}

wait_ready() {
  local logs
  for _ in $(seq 1 "$READY_TRIES"); do
    logs="$(compose logs --tail=50 bot 2>/dev/null || true)"
    if [[ "$logs" == *bot_ready* ]]; then return 0; fi
    sleep 2
  done
  return 1
}

find_live() {
  [[ "$(hostname -s)" == "$EXPECTED_HOST" ]] || die "Das ist nicht der neue Server $EXPECTED_HOST. Nichts wurde geändert."
  [[ -d "$APP/.git" && -f "$LIVE_DIR/.env" && -d "$LIVE_DIR/data" ]] || die "Live-Installation unter $LIVE_DIR nicht gefunden."
  OWNER="$(stat -c %U "$APP/.git")"
  LIVE_CONTAINER="$(compose ps -a -q bot)"
  [[ -n "$LIVE_CONTAINER" ]] || die "Kein Container des echten Bots gefunden. Nichts wurde geändert."
}

# Everything that must be true before a release. Changes nothing.
check() {
  local container changes
  find_live
  [[ "$(docker inspect -f '{{.State.Running}}' "$LIVE_CONTAINER")" == true ]] || die "Der echte Bot läuft gerade nicht. Bitte zuerst klären."
  [[ -d "$STAGING_APP/.git" ]] || die "Staging nicht gefunden."
  STAGING_OWNER="$(stat -c %U "$STAGING_APP/.git")"

  OLD_COMMIT="$(live_git rev-parse HEAD)"
  NEW_COMMIT="$(staging_git rev-parse HEAD)"
  if [[ -n "$(live_git status --porcelain --untracked-files=no)" ]]; then die "Im Live-Ordner wurden Dateien von Hand geändert. Bitte zuerst klären."; fi
  if [[ -n "$(staging_git status --porcelain --untracked-files=no)" ]]; then die "Im Staging-Ordner wurden Dateien von Hand geändert. Bitte zuerst klären."; fi
  if [[ -n "$1" && "$NEW_COMMIT" != "$1"* ]]; then die "Auf Staging liegt ${NEW_COMMIT:0:7}, freigegeben ist $1. Nichts wurde geändert."; fi

  container="$(docker ps -q --filter "label=com.docker.compose.project=$STAGING_PROJECT" --filter label=com.docker.compose.service=bot)"
  [[ -n "$container" ]] || die "Der Testbot läuft nicht. Starte ihn zuerst: amazon-staging start"
  OLD_IMAGE="$(docker inspect -f '{{.Image}}' "$LIVE_CONTAINER")"
  NEW_IMAGE="$(docker inspect -f '{{.Image}}' "$container")"
  OLD_VERSION="$(image_version "$OLD_IMAGE")"
  NEW_VERSION="$(image_version "$NEW_IMAGE")"
  # A failed staging build leaves the folder ahead of the running image.
  [[ "$(staging_git show "$NEW_COMMIT:package.json" | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p')" == "$NEW_VERSION" ]] \
    || die "Der Testbot läuft nicht mit dem Stand im Staging-Ordner. Starte zuerst: amazon-staging update"

  staging_git cat-file -e "$OLD_COMMIT^{commit}" 2>/dev/null || die "Der Live-Stand ${OLD_COMMIT:0:7} ist auf Staging unbekannt. Vergleich nicht möglich."
  # These parts need more than swapping the image.
  changes="$(staging_git diff --name-only "$OLD_COMMIT" "$NEW_COMMIT" -- src/persistence src/discord/commands.ts compose.vps.yaml)"
  [[ -z "$changes" ]] || die "Diese Version ändert Datenbank, Befehle oder Container-Einstellungen und braucht eine eigene Anleitung:
$changes"

  say "Live jetzt:  v$OLD_VERSION (${OLD_COMMIT:0:7})"
  echo "Neu:         v$NEW_VERSION (${NEW_COMMIT:0:7}), läuft auf Staging"
  echo "Datenbank:   keine Änderung am Aufbau, $(du -sh "$LIVE_DIR/data" | cut -f1) werden gesichert"
  echo "Freier Platz: $(df -h --output=avail "$LIVE_DIR" | tail -n 1 | tr -d ' ')"
  # Compared by version too: right after a release both folders are equal.
  if [[ "$OLD_COMMIT" == "$NEW_COMMIT" && "$OLD_VERSION" == "$NEW_VERSION" ]]; then die "Diese Version ist schon live."; fi
}

# Switches image and code folder; the database stays as it is.
switch_to() {
  docker tag "$1" "$LIVE_IMAGE" &&
    live_git checkout --quiet --detach "$2" &&
    compose up -d --no-build --force-recreate bot
}

cmd_deploy() {
  [[ "${1:-}" =~ ^[0-9a-f]{7,40}$ ]] || die "Bitte den freigegebenen Stand angeben: amazon-release deploy <Commit>"
  check "$1"
  local stamp backup
  stamp="$(date +%Y%m%d-%H%M%S)"
  backup="$BACKUPS/$stamp-vor-$NEW_VERSION"
  # Fetched from the staging folder, so exactly the tested commit arrives.
  live_git fetch --quiet "$STAGING_APP" "$NEW_COMMIT"
  install -d -m 700 "$BACKUPS" "$backup"
  docker tag "$OLD_IMAGE" "amazon-affiliate:vor-$NEW_VERSION"

  say "Halte den echten Bot an und sichere die Datenbank"
  # If anything breaks off before the switch, the old bot comes back up.
  trap 'compose start bot' EXIT
  compose stop bot
  # Copied while stopped, so the database and its WAL file belong together.
  if ! cp -a "$LIVE_DIR/data" "$backup/data" || ! diff -rq "$LIVE_DIR/data" "$backup/data"; then
    die "Die Sicherung ist fehlgeschlagen. Der alte Bot wird wieder gestartet."
  fi
  printf 'OLD_COMMIT=%s\nOLD_IMAGE=%s\nOLD_VERSION=%s\n' "$OLD_COMMIT" "$OLD_IMAGE" "$OLD_VERSION" > "$LAST"
  echo "Sicherung: $backup"

  trap - EXIT

  say "Starte v$NEW_VERSION"
  if switch_to "$NEW_IMAGE" "$NEW_COMMIT" && wait_ready; then
    say "FERTIG: Der echte Bot läuft mit v$NEW_VERSION (bot_ready). Zurück geht es mit: amazon-release rollback"
    return
  fi
  compose logs --tail=20 bot || true
  say "v$NEW_VERSION meldet kein bot_ready. Ich gehe zurück auf v$OLD_VERSION."
  if switch_to "$OLD_IMAGE" "$OLD_COMMIT" && wait_ready; then
    die "Das Update hat nicht geklappt. Der echte Bot läuft wieder mit v$OLD_VERSION."
  fi
  die "Auch v$OLD_VERSION meldet kein bot_ready. Bitte nichts wiederholen und diese Ausgabe schicken."
}

cmd_rollback() {
  find_live
  [[ -f "$LAST" ]] || die "Kein Release gefunden, zu dem es einen Weg zurück gibt."
  OLD_COMMIT="$(sed -n 's/^OLD_COMMIT=//p' "$LAST")"
  OLD_IMAGE="$(sed -n 's/^OLD_IMAGE=//p' "$LAST")"
  OLD_VERSION="$(sed -n 's/^OLD_VERSION=//p' "$LAST")"
  docker image inspect "$OLD_IMAGE" >/dev/null 2>&1 || die "Das alte Image v$OLD_VERSION fehlt. Nichts wurde geändert."
  say "Gehe zurück auf v$OLD_VERSION. Posts und Einstellungen bleiben erhalten."
  if switch_to "$OLD_IMAGE" "$OLD_COMMIT" && wait_ready; then
    say "FERTIG: Der echte Bot läuft wieder mit v$OLD_VERSION (bot_ready)."
    return
  fi
  compose logs --tail=20 bot || true
  die "v$OLD_VERSION meldet kein bot_ready. Bitte nichts wiederholen und diese Ausgabe schicken."
}

[[ "$EUID" == 0 ]] || die "Bitte als root starten."
case "${1:-}" in
  check) check "${2:-}"; say "ALLES BEREIT. Es wurde nichts geändert." ;;
  deploy) cmd_deploy "${2:-}" ;;
  rollback) cmd_rollback ;;
  *) echo "Benutzung: amazon-release check [Commit] | deploy <Commit> | rollback"; exit 1 ;;
esac
