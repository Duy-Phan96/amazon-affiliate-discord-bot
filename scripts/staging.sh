#!/usr/bin/env bash
# Runs the SAME Discord bot a second time for a staging server. See docs/STAGING.md.
# Live keeps handling only the production server, this container only the staging
# server, with its own code version, database, image and Compose project.
# The token is used from the live .env and never copied or printed.
set -euo pipefail

LIVE_DIR="${LIVE_DIR:-/opt/amazon-affiliate}"
STAGING_DIR="${STAGING_DIR:-/opt/amazon-affiliate-staging}"
DEFAULT_BRANCH="claude/queue-categories"
PROJECT="amazon-affiliate-staging"
APP="$STAGING_DIR/app"
ENV_FILE="$STAGING_DIR/.env"
LIVE_ENV="$LIVE_DIR/.env"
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

# After a server move, copied files can belong to a user that does not exist here.
set_owner() {
  OWNER="$(stat -c %U "$1")"
  id "$OWNER" >/dev/null 2>&1 || die "Der Besitzer von $1 (UID $(stat -c %u "$1")) existiert auf diesem Server nicht. Bitte zuerst klären, nichts wurde geändert."
}

ask_staging_server() {
  local value
  while true; do
    read -r -p 'Server-ID des Staging-Servers: ' value || die "Eingabe abgebrochen."
    value="${value//[[:space:]]/}"
    if [[ ! "$value" =~ ^[0-9]{17,20}$ ]]; then
      echo "Das ist keine Server-ID (17 bis 20 Ziffern). Bitte nochmal." >&2
    elif [[ "$value" == "$(env_value "$LIVE_ENV" DISCORD_GUILD_ID)" ]]; then
      echo "Das ist der Production-Server. Bitte die ID des Staging-Servers eingeben." >&2
    else
      printf '%s' "$value"
      return
    fi
  done
}

# Without a server ID the live bot answers on every server, so both containers
# would react on the staging server.
check_live() {
  [[ -d "$LIVE_DIR/app/.git" && -f "$LIVE_ENV" ]] || die "Live-Installation unter $LIVE_DIR nicht gefunden."
  [[ "$(env_value "$LIVE_ENV" DISCORD_GUILD_ID)" =~ ^[0-9]{17,20}$ ]] \
    || die "In $LIVE_ENV fehlt DISCORD_GUILD_ID. Der Live-Bot muss auf den Production-Server beschränkt sein, sonst antworten auf Staging beide."
}

require_setup() {
  check_live
  [[ -f "$ENV_FILE" && -f "$OVERRIDE" && -d "$APP/.git" ]] || die "Staging ist noch nicht eingerichtet. Starte: amazon-staging setup"
}

write_config() {
  local guild_id uid gid
  guild_id="$(ask_staging_server)"
  uid="$(id -u "$OWNER")"; gid="$(id -g "$OWNER")"
  if [[ "$uid" == 0 ]]; then uid=1000; gid=1000; fi
  mkdir -p "$STAGING_DIR/data"
  chown "$uid:$gid" "$STAGING_DIR/data"
  chmod 700 "$STAGING_DIR/data"

  # "environment" beats every env_file, so the production server ID from the live
  # .env can never reach this container. Limited restarts: a crash loop could use up
  # Discord's daily login limit, and Discord then resets the shared token.
  cat > "$OVERRIDE" <<YAML
services:
  bot:
    image: amazon-affiliate:staging
    env_file:
      - $LIVE_ENV
    environment:
      DISCORD_GUILD_ID: "$guild_id"
    restart: "on-failure:3"
YAML
  # Written last and in one step: this file marks the setup as complete.
  printf 'DISCORD_GUILD_ID=%s\nBOT_UID=%s\nBOT_GID=%s\n' "$guild_id" "$uid" "$gid" > "$ENV_FILE.new"
  mv "$ENV_FILE.new" "$ENV_FILE"
}

# The deploy key can be tied to the live checkout (core.sshCommand), which a fresh
# clone from GitHub would not know. So copy the code locally and take over the
# remote and SSH setting. Also repairs a folder that was cloned by hand.
prepare_checkout() {
  local remote ssh_command
  remote="$(as_owner git -C "$LIVE_DIR/app" remote get-url origin)"
  ssh_command="$(as_owner git -C "$LIVE_DIR/app" config --get core.sshCommand || true)"
  if [[ ! -d "$APP/.git" ]]; then
    install -d -o "$OWNER" -g "$(id -gn "$OWNER")" "$APP"
    say "Kopiere den Code nach $APP"
    as_owner git clone --no-hardlinks --no-checkout "$LIVE_DIR/app" "$APP"
  fi
  as_owner git -C "$APP" remote set-url origin "$remote"
  if [[ -n "$ssh_command" ]]; then as_owner git -C "$APP" config core.sshCommand "$ssh_command"; fi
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
  say "Registriere /amazon auf dem Staging-Server"
  compose run --rm --no-deps bot npm run commands:register \
    || die "Registrierung fehlgeschlagen. Ist der Bot schon auf dem Staging-Server und die Server-ID richtig? Neu eingeben: amazon-staging setup"
  compose up -d --no-build --force-recreate bot
  local logs
  for _ in $(seq 1 30); do
    logs="$(compose logs --tail=50 bot 2>/dev/null || true)"
    if [[ "$logs" == *bot_ready* ]]; then
      say "FERTIG: Staging läuft (bot_ready), Stand $(cat "$STAGING_DIR/branch"). Production wurde nicht verändert."
      return
    fi
    sleep 2
  done
  compose logs --tail=20 bot
  die "Der Bot meldet auf Staging kein bot_ready. Production läuft unverändert weiter."
}

cmd_setup() {
  local branch="${1:-$DEFAULT_BRANCH}" answer
  check_live
  set_owner "$LIVE_DIR/app/.git"
  prepare_checkout
  answer=n
  if [[ -f "$ENV_FILE" ]]; then
    read -r -p 'Ein Staging-Server ist schon eingetragen. Behalten? [J/n] ' answer || die "Eingabe abgebrochen."
  fi
  if [[ "$answer" == [nN]* ]]; then write_config; fi

  # View Channel, Send Messages, Embed Links, Read Message History (as in test-support.mjs).
  say "Öffne diesen Link im Browser und füge deinen Bot zum Staging-Server hinzu:"
  echo "https://discord.com/oauth2/authorize?client_id=$(env_value "$LIVE_ENV" DISCORD_CLIENT_ID)&guild_id=$(env_value "$ENV_FILE" DISCORD_GUILD_ID)&disable_guild_select=true&integration_type=0&scope=bot+applications.commands&permissions=84992"
  read -r -p 'Bot ist auf dem Staging-Server? Dann Enter drücken. ' answer || die "Eingabe abgebrochen."
  checkout_branch "$branch"
  deploy
}

cmd_update() {
  require_setup
  set_owner "$APP/.git"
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
