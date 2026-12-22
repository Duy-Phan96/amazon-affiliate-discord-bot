#!/usr/bin/env bash
# Staging copy of the bot on the same VPS as the live bot. See docs/STAGING.md.
# Own folder, Discord application, server, database, image and Compose project.
# Reads two IDs and the Git remote from the live installation; never writes there.
set -euo pipefail

LIVE_DIR="${LIVE_DIR:-/opt/amazon-affiliate}"
STAGING_DIR="${STAGING_DIR:-/opt/amazon-affiliate-staging}"
DEFAULT_BRANCH="claude/queue-categories"
PROJECT="amazon-affiliate-staging"
APP="$STAGING_DIR/app"
ENV_FILE="$STAGING_DIR/.env"
OVERRIDE="$STAGING_DIR/compose.override.yaml"

say() { printf '\n%s\n' "$*"; }
die() { printf '\nSTOPP: %s\n' "$*" >&2; exit 1; }

# Prints one value from an env file. Only ever called for non-secret keys.
env_value() {
  sed -n "s/^[[:space:]]*$2[[:space:]]*=//p" "$1" | tail -n 1 | tr -d "\"' \r"
}

# -p and the image override keep every command away from the live project,
# because compose.vps.yaml itself names the live project and image.
compose() {
  docker compose -p "$PROJECT" --project-directory "$APP" --env-file "$ENV_FILE" \
    -f "$APP/compose.vps.yaml" -f "$OVERRIDE" "$@"
}

# The folder owner holds the GitHub access; root does not.
as_owner() { sudo -H -u "$OWNER" "$@"; }

ask_id() {
  local label="$1" live_key="$2" value
  while true; do
    read -r -p "$label: " value || die "Eingabe abgebrochen."
    value="${value//[[:space:]]/}"
    if [[ ! "$value" =~ ^[0-9]{17,20}$ ]]; then
      echo "Das ist keine Discord-ID (17 bis 20 Ziffern). Bitte nochmal." >&2
    elif [[ "$value" == "$(env_value "$LIVE_DIR/.env" "$live_key")" ]]; then
      echo "Diese ID gehört zum Live-Bot. Staging braucht eine eigene." >&2
    else
      printf '%s' "$value"
      return
    fi
  done
}

require_setup() {
  [[ -f "$ENV_FILE" && -f "$OVERRIDE" && -d "$APP/.git" ]] || die "Staging ist noch nicht eingerichtet. Starte: amazon-staging setup"
}

write_env() {
  local client_id guild_id token uid gid
  say "Die Werte kommen aus der NEUEN Test-Anwendung und dem Test-Server."
  client_id="$(ask_id 'Application ID der Test-Anwendung' DISCORD_CLIENT_ID)"
  guild_id="$(ask_id 'Server-ID des Test-Servers' DISCORD_GUILD_ID)"
  read -r -s -p 'Bot-Token der Test-Anwendung (Eingabe bleibt unsichtbar): ' token || die "Eingabe abgebrochen."
  echo
  token="${token//[[:space:]]/}"
  [[ "$token" =~ ^[A-Za-z0-9._-]{50,}$ ]] || die "Das sieht nicht nach einem Bot-Token aus. Starte setup nochmal."

  uid="$(id -u "$OWNER")"; gid="$(id -g "$OWNER")"
  if [[ "$uid" == 0 ]]; then uid=1000; gid=1000; fi
  mkdir -p "$STAGING_DIR/data"
  chown "$uid:$gid" "$STAGING_DIR/data"
  chmod 700 "$STAGING_DIR/data"

  cat > "$OVERRIDE" <<YAML
services:
  bot:
    image: amazon-affiliate:staging
YAML
  # Written last and in one step: this file marks the setup as complete.
  (
    umask 077
    printf 'DISCORD_TOKEN=%s\nDISCORD_CLIENT_ID=%s\nDISCORD_GUILD_ID=%s\nBOT_UID=%s\nBOT_GID=%s\n' \
      "$token" "$client_id" "$guild_id" "$uid" "$gid" > "$ENV_FILE.new"
  )
  mv "$ENV_FILE.new" "$ENV_FILE"
}

checkout_branch() {
  local branch="$1"
  say "Hole Stand: $branch"
  as_owner git -C "$APP" fetch origin "$branch" || die "Branch $branch nicht gefunden oder kein GitHub-Zugang."
  as_owner git -C "$APP" checkout --detach FETCH_HEAD
  printf '%s\n' "$branch" > "$STAGING_DIR/branch"
}

deploy() {
  say "Baue Staging-Version (kann ein paar Minuten dauern)"
  compose build bot
  say "Registriere /amazon auf dem Test-Server"
  compose run --rm --no-deps bot npm run commands:register \
    || die "Registrierung fehlgeschlagen. Ist der Bot auf dem Test-Server, und passen Token, Application ID und Server-ID zusammen? Werte neu eingeben: amazon-staging setup"
  compose up -d --no-build --force-recreate bot
  local logs
  for _ in $(seq 1 30); do
    logs="$(compose logs --tail=50 bot 2>/dev/null || true)"
    if [[ "$logs" == *bot_ready* ]]; then
      say "FERTIG: Staging läuft (bot_ready), Stand $(cat "$STAGING_DIR/branch"). Der Live-Bot wurde nicht verändert."
      return
    fi
    sleep 2
  done
  compose logs --tail=20 bot
  die "Der Bot meldet kein bot_ready. Ist Message Content Intent in der Test-Anwendung an? Danach: amazon-staging update"
}

cmd_setup() {
  local branch="${1:-$DEFAULT_BRANCH}" remote answer
  [[ -d "$LIVE_DIR/app/.git" && -f "$LIVE_DIR/.env" ]] || die "Live-Installation unter $LIVE_DIR nicht gefunden."
  OWNER="$(stat -c %U "$LIVE_DIR/app/.git")"
  if [[ ! -d "$APP/.git" ]]; then
    remote="$(as_owner git -C "$LIVE_DIR/app" remote get-url origin)"
    install -d -o "$OWNER" -g "$(id -gn "$OWNER")" "$APP"
    say "Lade den Code in $APP"
    as_owner git clone "$remote" "$APP"
  fi
  answer=n
  if [[ -f "$ENV_FILE" ]]; then
    read -r -p 'Zugangsdaten für Staging sind schon da. Behalten? [J/n] ' answer || die "Eingabe abgebrochen."
  fi
  if [[ "$answer" == [nN]* ]]; then write_env; fi

  # View Channel, Send Messages, Embed Links, Read Message History (as in test-support.mjs).
  say "Öffne diesen Link im Browser und füge den Test-Bot zum Test-Server hinzu:"
  echo "https://discord.com/oauth2/authorize?client_id=$(env_value "$ENV_FILE" DISCORD_CLIENT_ID)&guild_id=$(env_value "$ENV_FILE" DISCORD_GUILD_ID)&disable_guild_select=true&integration_type=0&scope=bot+applications.commands&permissions=84992"
  read -r -p 'Bot ist auf dem Test-Server? Dann Enter drücken. ' answer || die "Eingabe abgebrochen."
  checkout_branch "$branch"
  deploy
}

cmd_update() {
  require_setup
  OWNER="$(stat -c %U "$APP/.git")"
  local branch="${1:-}"
  if [[ -z "$branch" ]]; then branch="$(cat "$STAGING_DIR/branch" 2>/dev/null || echo "$DEFAULT_BRANCH")"; fi
  checkout_branch "$branch"
  deploy
}

[[ "$EUID" == 0 ]] || die "Bitte als root starten (sudo amazon-staging ...)."
case "${1:-}" in
  setup) cmd_setup "${2:-}" ;;
  update) cmd_update "${2:-}" ;;
  stop) require_setup; compose stop bot ;;
  start) require_setup; compose up -d --no-build bot ;;
  logs) require_setup; compose logs --tail=50 bot ;;
  status) require_setup; echo "Branch: $(cat "$STAGING_DIR/branch" 2>/dev/null || echo unbekannt)"; compose ps ;;
  *) echo "Benutzung: amazon-staging setup | update [branch] | stop | start | logs | status"; exit 1 ;;
esac
