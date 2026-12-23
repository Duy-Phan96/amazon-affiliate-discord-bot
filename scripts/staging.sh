#!/usr/bin/env bash
# Runs a separate test bot for a staging server next to the live bot. See docs/STAGING.md.
# Own Discord application and token, server, code version, database, image and
# Compose project. The live installation is only read, never changed. Both bots
# must never use the same token, so every command that starts staging checks it.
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

# Prints one value from an env file. Never let a token from here reach the terminal.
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

ask_id() {
  # An ID given on the command line is checked like a typed one.
  local label="$1" live_key="$2" given="${3:-}" value
  while true; do
    if [[ -n "$given" ]]; then value="$given"; given=""
    else read -r -p "$label: " value || die "Eingabe abgebrochen."; fi
    value="${value//[[:space:]]/}"
    if [[ ! "$value" =~ ^[0-9]{17,20}$ ]]; then
      echo "Das ist keine Discord-ID (17 bis 20 Ziffern). Bitte nochmal." >&2
    elif [[ "$value" == "$(env_value "$LIVE_ENV" "$live_key")" ]]; then
      echo "Diese ID gehört zu Production. Staging braucht eine eigene." >&2
    else
      printf '%s' "$value"
      return
    fi
  done
}

check_live() {
  [[ -d "$LIVE_DIR/app/.git" && -f "$LIVE_ENV" ]] || die "Live-Installation unter $LIVE_DIR nicht gefunden."
}

is_live_token() { [[ "$1" == "$(env_value "$LIVE_ENV" DISCORD_TOKEN)" ]]; }

check_own_token() {
  local token
  token="$(env_value "$ENV_FILE" DISCORD_TOKEN)"
  [[ -n "$token" ]] || die "Für Staging ist kein eigener Token eingetragen. Starte: amazon-staging setup"
  if is_live_token "$token"; then die "Staging hat denselben Token wie der echte Bot. Nichts wurde gestartet. Eigenen Token eintragen: amazon-staging setup"; fi
}

require_setup() {
  check_live
  [[ -f "$ENV_FILE" && -f "$OVERRIDE" && -d "$APP/.git" ]] || die "Staging ist noch nicht eingerichtet. Starte: amazon-staging setup"
}

write_config() {
  local client_id guild_id token uid gid
  say "Die Werte kommen aus der Test-Anwendung und vom Staging-Server, nicht vom echten Bot."
  client_id="$(ask_id 'Application ID des Testbots' DISCORD_CLIENT_ID "${1:-}")"
  guild_id="$(ask_id 'Server-ID des Staging-Servers' DISCORD_GUILD_ID "${2:-}")"
  read -r -s -p 'Token des Testbots (Eingabe bleibt unsichtbar): ' token || die "Eingabe abgebrochen."
  echo
  token="${token//[[:space:]]/}"
  [[ "$token" =~ ^[A-Za-z0-9._-]{50,}$ ]] || die "Das sieht nicht nach einem Bot-Token aus. Nichts wurde gespeichert. Starte setup nochmal."
  if is_live_token "$token"; then die "Das ist der Token des echten Bots. Nichts wurde gespeichert. Bitte den Token des Testbots nehmen."; fi

  uid="$(id -u "$OWNER")"; gid="$(id -g "$OWNER")"
  if [[ "$uid" == 0 ]]; then uid=1000; gid=1000; fi
  mkdir -p "$STAGING_DIR/data"
  chown "$uid:$gid" "$STAGING_DIR/data"
  chmod 700 "$STAGING_DIR/data"

  # Limited restarts: a crash loop could use up Discord's daily login limit, and
  # Discord then resets the token.
  cat > "$OVERRIDE" <<YAML
services:
  bot:
    image: amazon-affiliate:staging
    restart: "on-failure:3"
YAML
  # Written last and in one step: this file marks the setup as complete.
  (
    umask 077
    printf 'DISCORD_TOKEN=%s\nDISCORD_CLIENT_ID=%s\nDISCORD_GUILD_ID=%s\nBOT_UID=%s\nBOT_GID=%s\n' \
      "$token" "$client_id" "$guild_id" "$uid" "$gid" > "$ENV_FILE.new"
  )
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
  check_own_token
  say "Baue Staging-Version (kann ein paar Minuten dauern)"
  compose build bot
  say "Registriere /amazon auf dem Staging-Server"
  compose run --rm --no-deps bot npm run commands:register \
    || die "Registrierung fehlgeschlagen. Ist der Testbot schon auf dem Staging-Server, und passen Token, Application ID und Server-ID zusammen? Neu eingeben: amazon-staging setup"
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
  die "Der Testbot meldet kein bot_ready. Ist Message Content Intent in der Test-Anwendung an? Danach: amazon-staging update. Production läuft unverändert weiter."
}

cmd_setup() {
  local client_id="" guild_id="" branch answer
  if [[ "${1:-}" =~ ^[0-9]+$ ]]; then
    [[ -n "${2:-}" ]] || die "Bitte beide IDs angeben: amazon-staging setup <Application ID> <Server-ID>"
    client_id="$1"; guild_id="$2"; shift 2
  fi
  branch="${1:-$DEFAULT_BRANCH}"
  check_live
  set_owner "$LIVE_DIR/app/.git"
  prepare_checkout
  answer=n
  # A folder from the earlier version has no token of its own and is asked again.
  if [[ -z "$client_id" && -f "$ENV_FILE" && -n "$(env_value "$ENV_FILE" DISCORD_TOKEN)" ]]; then
    read -r -p 'Ein Testbot ist schon eingetragen. Behalten? [J/n] ' answer || die "Eingabe abgebrochen."
  fi
  if [[ "$answer" == [nN]* ]]; then write_config "$client_id" "$guild_id"; fi

  # View Channel, Send Messages, Embed Links, Read Message History (as in test-support.mjs).
  say "Öffne diesen Link im Browser und füge den Testbot zum Staging-Server hinzu:"
  echo "https://discord.com/oauth2/authorize?client_id=$(env_value "$ENV_FILE" DISCORD_CLIENT_ID)&guild_id=$(env_value "$ENV_FILE" DISCORD_GUILD_ID)&disable_guild_select=true&integration_type=0&scope=bot+applications.commands&permissions=84992"
  read -r -p 'Testbot ist auf dem Staging-Server? Dann Enter drücken. ' answer || die "Eingabe abgebrochen."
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
  setup) shift; cmd_setup "$@" ;;
  update) cmd_update "${2:-}" ;;
  stop) require_setup; compose stop bot ;;
  start) require_setup; check_own_token; compose up -d --no-build bot ;;
  logs) require_setup; compose logs --tail=50 bot ;;
  status) require_setup; echo "Branch: $(cat "$STAGING_DIR/branch" 2>/dev/null || echo unbekannt)"; compose ps ;;
  *) echo "Benutzung: amazon-staging setup [Application-ID Server-ID] [branch] | update [branch] | stop | start | logs | status"; exit 1 ;;
esac
