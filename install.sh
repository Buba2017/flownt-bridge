#!/usr/bin/env bash
# Flownt Bridge — one-command installer for macOS and Linux
#
#   curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh | bash
#
# Downloads the prebuilt binary for this platform from the GitHub releases (no Node.js or
# repository checkout needed), clears the macOS quarantine flag, sets up autostart (launchd
# or systemd) and starts the bridge. Running it again updates to the latest release.
#
# Linux (systemd): optional settings passed to the installer are stored in
# flownt-bridge.env (mode 0600) next to the binary and kept on later updates, e.g. to
# reach the web UI from other devices on the LAN (Raspberry Pi):
#
#   curl -fsSL …/install.sh | sudo FLOWNT_BRIDGE_HOST=0.0.0.0 FLOWNT_BRIDGE_ADMIN_PASSWORD='…' bash
#
# Supported: FLOWNT_BRIDGE_HOST, FLOWNT_BRIDGE_ADMIN_PASSWORD, FLOWNT_ALLOWED_ORIGINS,
# FLOWNT_EDGE_URL, FLOWNT_BRIDGE_ALLOWED_HOSTS, FLOWNT_AUTO_UPDATE. Without
# FLOWNT_BRIDGE_HOST the bridge listens on this computer only (127.0.0.1).
#
# Root installs on Debian-based Linux (Raspberry Pi OS, Ubuntu) also install FFmpeg via apt
# for the camera of RTSP printers (X1, P2, H2, X2); FLOWNT_SKIP_FFMPEG=1 skips that. They
# get a daily systemd timer that updates the bridge to the latest release (checksum
# verified, never during a print, rollback when the new binary does not start);
# FLOWNT_AUTO_UPDATE=0 turns it off. Both are no-ops on macOS and for user installs.
#
# The binary is verified against the release's SHA256SUMS; the install stops if it does
# not match. FLOWNT_VERSION=v0.10.0 installs a specific release; FLOWNT_SKIP_CHECKSUM=1
# skips the check (only for old releases published without SHA256SUMS).
#
# The whole script runs from main() at the very end, so a download that breaks off
# halfway through (curl | bash) executes nothing at all.
set -euo pipefail

REPO="Buba2017/flownt-bridge"
PORT=7432
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BOLD='\033[1m'; NC='\033[0m'
say() { echo -e "$@"; }

# ── 1) OS + architecture → release asset ──────────────────────────────────────
detect_platform() {
  OS="$(uname -s)"; ARCH="$(uname -m)"
  case "$OS" in
    Darwin) PLATFORM="macos" ;;
    Linux)  PLATFORM="linux" ;;
    *) say "${RED}Nicht unterstütztes Betriebssystem: $OS${NC}"; exit 1 ;;
  esac
  case "$ARCH" in
    arm64|aarch64) A="arm64" ;;
    x86_64|amd64)  A="x64"   ;;
    *) say "${RED}Nicht unterstützte Architektur: $ARCH${NC}"; exit 1 ;;
  esac
  [ "$PLATFORM" = "linux" ] && require_64bit_userland
  ASSET="flownt-bridge-${PLATFORM}-${A}"
}

# A 32-bit OS on a 64-bit CPU (Raspberry Pi OS 32-bit on a Pi 4/5) reports a 64-bit
# kernel via uname -m, but cannot run the arm64 binary (systemd: status=203/EXEC).
# Catch it here instead of installing a binary that never starts (review B-H2).
require_64bit_userland() {
  local BITS DPKG_ARCH
  BITS="$(getconf LONG_BIT 2>/dev/null || true)"
  DPKG_ARCH="$(dpkg --print-architecture 2>/dev/null || true)"
  case "$BITS:$DPKG_ARCH" in
    64:|64:arm64|64:amd64|:arm64|:amd64|:) return 0 ;;
  esac
  say "${RED}64-Bit-Betriebssystem nötig.${NC}"
  say "  Der Prozessor bzw. Kernel ist 64-Bit ($ARCH), das installierte Betriebssystem aber 32-Bit"
  say "  (getconf LONG_BIT: ${BITS:-?}, dpkg: ${DPKG_ARCH:-?}). Die fertige Binary ist 64-Bit und"
  say "  würde hier nicht starten (systemd: status=203/EXEC)."
  say "  Bitte ein 64-Bit-System installieren, z. B. ${BOLD}Raspberry Pi OS (64-bit)${NC}, und den"
  say "  Installer danach erneut ausführen."
  exit 1
}

# Pin one release for binary and checksums, so a release published in between cannot
# mix them up: FLOWNT_VERSION, else the tag "latest" currently redirects to. The lookup
# may fail (no network, GitHub down): under set -e -o pipefail the `|| true` keeps the
# script alive so the releases/latest/download fallback below is actually reachable.
resolve_release() {
  TAG="${FLOWNT_VERSION:-}"
  if [ -z "$TAG" ]; then
    TAG="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" 2>/dev/null | sed -n 's#.*/releases/tag/##p' || true)"
  fi
  if [ -n "$TAG" ]; then
    BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  else
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
  fi
  URL="${BASE_URL}/${ASSET}"
}

# Install location: a system path for a root install (Linux → systemd system service),
# otherwise per user. Keeps the service (running as a non-root user) from having to
# execute a binary below /root.
resolve_paths() {
  if [ "$PLATFORM" = "linux" ] && [ "$(id -u)" = "0" ]; then
    INSTALL_DIR="/opt/flownt-bridge"
  else
    INSTALL_DIR="$HOME/.flownt-bridge"
  fi
  BIN="$INSTALL_DIR/flownt-bridge"
  ENV_FILE="$INSTALL_DIR/flownt-bridge.env"
  SUDO_PREFIX=""; [ "$(id -u)" = "0" ] && SUDO_PREFIX="sudo "
  INSTALLER_CMD="curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | ${SUDO_PREFIX}FLOWNT_BRIDGE_HOST=0.0.0.0 FLOWNT_BRIDGE_ADMIN_PASSWORD='…' bash"
}

# ── 2) Network access (Linux, systemd) ────────────────────────────────────────
# Since v0.10.0 the bridge binds to loopback unless FLOWNT_BRIDGE_HOST is set; v0.9.5
# listened on all interfaces. An existing installation that never stored a host would
# silently lose LAN access on a routine update (review E1), so ask once.
env_has() { [ -f "$ENV_FILE" ] && grep -q "^$1=" "$ENV_FILE"; }
env_get() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$ENV_FILE" | tail -1
}
is_loopback_host() {
  case "$1" in ""|localhost|127.*|::1|"[::1]") return 0 ;; *) return 1 ;; esac
}
existing_linux_service() {
  if [ "$(id -u)" = "0" ]; then
    [ -f /etc/systemd/system/flownt-bridge.service ]
  else
    [ -f "$HOME/.config/systemd/user/flownt-bridge.service" ]
  fi
}
# /dev/tty is readable by permission even without a controlling terminal; only an
# actual open tells us whether someone can answer (curl | bash from a terminal: yes;
# cron, CI, a pipe without terminal: no).
have_tty() { ( : < /dev/tty ) 2>/dev/null; }

# Sets FLOWNT_BRIDGE_ADMIN_PASSWORD from the terminal: hidden input, twice, 8+ chars.
read_admin_password() {
  local P1 P2 TRY
  for TRY in 1 2 3; do
    printf 'Admin-Passwort für die Web-Oberfläche (mind. 8 Zeichen): ' > /dev/tty
    IFS= read -rs P1 < /dev/tty; printf '\n' > /dev/tty
    if [ "${#P1}" -lt 8 ]; then say "  ${YELLOW}Zu kurz, mindestens 8 Zeichen.${NC}"; continue; fi
    printf 'Passwort wiederholen: ' > /dev/tty
    IFS= read -rs P2 < /dev/tty; printf '\n' > /dev/tty
    if [ "$P1" != "$P2" ]; then say "  ${YELLOW}Die Passwörter stimmen nicht überein.${NC}"; continue; fi
    FLOWNT_BRIDGE_ADMIN_PASSWORD="$P1"
    return 0
  done
  say "${RED}Kein gültiges Passwort eingegeben. Abbruch, es wurde nichts geändert.${NC}"
  exit 1
}

ask_network_access() {
  [ "$PLATFORM" = "linux" ] || return 0
  [ -z "${FLOWNT_BRIDGE_HOST:-}" ] || return 0   # passed explicitly
  ! env_has FLOWNT_BRIDGE_HOST || return 0        # decided on an earlier run, keep it
  existing_linux_service || return 0              # fresh install: loopback, hint at the end
  say "${BOLD}Bestehende Installation gefunden.${NC} Seit v0.10.0 ist die Web-Oberfläche standardmäßig nur"
  say "noch auf diesem Gerät erreichbar (127.0.0.1), nicht mehr im ganzen Netzwerk."
  if have_tty; then
    local ANSWER
    printf 'Soll die Bridge weiterhin aus dem Netzwerk erreichbar sein (z. B. vom Laptop auf den Pi)? [j/N] ' > /dev/tty
    IFS= read -r ANSWER < /dev/tty
    case "$ANSWER" in
      j|J|ja|Ja|JA|y|Y|yes|Yes)
        FLOWNT_BRIDGE_HOST="0.0.0.0"
        if [ -z "${FLOWNT_BRIDGE_ADMIN_PASSWORD:-}" ] && ! env_has FLOWNT_BRIDGE_ADMIN_PASSWORD; then
          say "  Dafür ist ein Admin-Passwort Pflicht. Die Oberfläche fragt es beim Aufruf ab."
          read_admin_password
        fi
        say "${GREEN}✓ Netzfreigabe wird in ${ENV_FILE} gespeichert${NC} (bleibt bei Updates erhalten)"
        ;;
      *)
        say "  Ok, nur auf diesem Gerät. Freigeben geht jederzeit später, siehe Hinweis am Ende."
        ;;
    esac
  else
    say ""
    say "${YELLOW}${BOLD}⚠ Kein Terminal für Rückfragen.${NC}${YELLOW} Nach diesem Update ist die Oberfläche nur noch auf diesem${NC}"
    say "${YELLOW}  Gerät erreichbar.${NC} Soll sie weiter aus dem Netzwerk erreichbar sein, den Installer so"
    say "  ausführen (Passwort frei wählen, mindestens 8 Zeichen):"
    say ""
    say "    ${BOLD}${INSTALLER_CMD}${NC}"
    say ""
  fi
}

# A LAN bind without an admin password leaves the setup UI open to everyone on the
# network, so the installer refuses it (README: password mandatory on the LAN).
check_network_settings() {
  [ "$PLATFORM" = "linux" ] || return 0
  local HOST
  HOST="${FLOWNT_BRIDGE_HOST:-$(env_get FLOWNT_BRIDGE_HOST)}"
  ! is_loopback_host "$HOST" || return 0
  [ -z "${FLOWNT_BRIDGE_ADMIN_PASSWORD:-}" ] || return 0
  ! env_has FLOWNT_BRIDGE_ADMIN_PASSWORD || return 0
  say "${RED}Abbruch: FLOWNT_BRIDGE_HOST=${HOST}, aber kein Admin-Passwort.${NC}"
  say "  Mit dieser Adresse ist die Web-Oberfläche aus dem Netzwerk erreichbar; ohne Passwort"
  say "  könnte jeder im Netz Drucker und Einstellungen ändern. Es wurde nichts geändert."
  say "  Entweder beides zusammen übergeben (wird in ${ENV_FILE} gespeichert):"
  say "    ${INSTALLER_CMD}"
  if [ -z "${FLOWNT_BRIDGE_HOST:-}" ]; then
    say "  Oder die Zeile FLOWNT_BRIDGE_HOST=… aus ${ENV_FILE} löschen (dann nur dieses Gerät)."
  fi
  exit 1
}

# ── 3) Download + checksum ────────────────────────────────────────────────────
checksum_fail() {
  say "${RED}Prüfsummen-Fehler:${NC} $1"
  say "  Die Binary wurde NICHT installiert. Bitte später erneut versuchen oder melden:"
  say "  https://github.com/${REPO}/issues"
  say "  (Nur für ältere Releases ohne SHA256SUMS: mit FLOWNT_SKIP_CHECKSUM=1 erneut ausführen.)"
  rm -f "$BIN.tmp"; exit 1
}

download_binary() {
  # curl sets NO macOS quarantine flag → no Gatekeeper block
  say "Lade ${BOLD}${ASSET}${NC} …"
  mkdir -p "$INSTALL_DIR"
  if ! curl -fSL --progress-bar "$URL" -o "$BIN.tmp"; then
    say "${RED}Download fehlgeschlagen.${NC} Asset '${ASSET}' evtl. (noch) nicht in den Releases:"
    say "  https://github.com/${REPO}/releases/latest"
    rm -f "$BIN.tmp"; exit 1
  fi

  # Verify against the release's SHA256SUMS (fail closed)
  if [ "${FLOWNT_SKIP_CHECKSUM:-}" = "1" ]; then
    say "${YELLOW}⚠ Prüfsumme NICHT geprüft (FLOWNT_SKIP_CHECKSUM=1).${NC}"
  else
    local SUMS EXPECTED ACTUAL
    SUMS="$(curl -fsSL "${BASE_URL}/SHA256SUMS" 2>/dev/null)" \
      || checksum_fail "SHA256SUMS für ${TAG:-latest} nicht gefunden."
    EXPECTED="$(printf '%s\n' "$SUMS" | awk -v f="$ASSET" '$2 == f || $2 == "*" f { print tolower($1); exit }')"
    [ -n "$EXPECTED" ] || checksum_fail "kein Eintrag für ${ASSET} in SHA256SUMS."
    if command -v sha256sum >/dev/null 2>&1; then
      ACTUAL="$(sha256sum "$BIN.tmp" | awk '{ print tolower($1) }')"
    elif command -v shasum >/dev/null 2>&1; then
      ACTUAL="$(shasum -a 256 "$BIN.tmp" | awk '{ print tolower($1) }')"
    else
      checksum_fail "weder sha256sum noch shasum vorhanden."
    fi
    [ "$ACTUAL" = "$EXPECTED" ] || checksum_fail "${ASSET} stimmt nicht mit SHA256SUMS überein (erwartet ${EXPECTED}, erhalten ${ACTUAL})."
    say "${GREEN}✓ Prüfsumme ok${NC} (${TAG:-latest})"
  fi
  mv "$BIN.tmp" "$BIN"
  chmod +x "$BIN"
  # Defensive: strip a quarantine flag should one exist anyway (macOS)
  [ "$PLATFORM" = "macos" ] && xattr -d com.apple.quarantine "$BIN" 2>/dev/null || true
  # Installed release for the updater (fallback when the bridge is not running).
  if [ -n "${TAG:-}" ]; then printf '%s\n' "$TAG" > "$INSTALL_DIR/VERSION"; fi
  say "${GREEN}✓ Binary installiert:${NC} $BIN"
}

# ── 3b) FFmpeg for RTSP cameras (Linux root install, apt) ─────────────────────
# X1, P2, H2 and X2 stream RTSP; the bridge needs ffmpeg in the PATH for them (CAMERA.md).
# A missing ffmpeg was the most common camera support case on the Pi, so a root install
# on a Debian-based system installs it. Never fatal: the bridge works without it.
FFMPEG_HINT=0
install_ffmpeg() {
  local FF="${FLOWNT_FFMPEG_PATH:-ffmpeg}"
  command -v "$FF" >/dev/null 2>&1 && return 0
  [ "${FLOWNT_SKIP_FFMPEG:-}" != "1" ] || return 0
  if [ "$PLATFORM" != "linux" ] || [ "$(id -u)" != "0" ] || ! command -v apt-get >/dev/null 2>&1; then
    FFMPEG_HINT=1; return 0
  fi
  say "Installiere ${BOLD}FFmpeg${NC} für die Kamera von X1/P2/H2/X2 (apt, kann ein paar Minuten dauern) …"
  if (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ffmpeg) >/dev/null; then
    say "${GREEN}✓ FFmpeg installiert${NC}"
  else
    say "${YELLOW}⚠ FFmpeg konnte nicht installiert werden.${NC} Die Bridge läuft trotzdem; für die Kamera später:"
    say "    sudo apt update && sudo apt install -y ffmpeg"
  fi
}

# ── 3c) Automatic updates (Linux root install, systemd timer) ─────────────────
# A Pi in the corner never gets a manual update. The timer runs update.sh once a day;
# the script checks the latest release, verifies SHA256SUMS, skips while a print is
# running and restores the previous binary when the new one does not start. Root
# installs always live in /opt/flownt-bridge, so the paths below are literal.
normalize_auto_update() {
  case "${FLOWNT_AUTO_UPDATE:-}" in
    0|false|no|nein|off|aus) FLOWNT_AUTO_UPDATE=0 ;;
    *) FLOWNT_AUTO_UPDATE=1 ;;
  esac
}
ask_auto_update() {
  [ "$PLATFORM" = "linux" ] && [ "$(id -u)" = "0" ] || return 0
  if [ -n "${FLOWNT_AUTO_UPDATE:-}" ]; then normalize_auto_update; return 0; fi   # passed explicitly
  if env_has FLOWNT_AUTO_UPDATE; then
    FLOWNT_AUTO_UPDATE="$(env_get FLOWNT_AUTO_UPDATE)"; normalize_auto_update; return 0   # decided earlier
  fi
  if have_tty; then
    local ANSWER
    printf 'Automatische Updates einrichten (täglich nachts, nie während eines Drucks)? [J/n] ' > /dev/tty
    IFS= read -r ANSWER < /dev/tty
    case "$ANSWER" in
      n|N|nein|Nein|NEIN|no|No) FLOWNT_AUTO_UPDATE=0; say "  Ok, Updates von Hand (Installer erneut ausführen)." ;;
      *) FLOWNT_AUTO_UPDATE=1 ;;
    esac
  else
    FLOWNT_AUTO_UPDATE=1
    say "Automatische Updates werden eingerichtet (abschalten: FLOWNT_AUTO_UPDATE=0 beim Installer)."
  fi
}

UPDATER=/opt/flownt-bridge/update.sh
write_updater() {
  cat > "$UPDATER" <<'EOF'
#!/usr/bin/env bash
# Flownt Bridge — unattended update, run by flownt-bridge-update.timer.
# Written by install.sh on every install; do not edit, changes are overwritten.
# Compares the running version with the latest release, verifies SHA256SUMS, skips
# while a print is running, restarts the service and restores the previous binary
# when the new one does not start. Output goes to the journal (flownt-bridge-update).
set -euo pipefail
REPO="@REPO@"; ASSET="@ASSET@"
INSTALL_DIR=/opt/flownt-bridge
BIN="$INSTALL_DIR/flownt-bridge"; ENV_FILE="$INSTALL_DIR/flownt-bridge.env"; VERSION_FILE="$INSTALL_DIR/VERSION"
PORT="$(sed -n 's/^FLOWNT_BRIDGE_PORT="\{0,1\}\([0-9]*\)"\{0,1\}$/\1/p' "$ENV_FILE" 2>/dev/null | tail -1)"; PORT="${PORT:-7432}"
log() { echo "$*"; }
fail() { log "ERROR: $*"; rm -f /opt/flownt-bridge/flownt-bridge.tmp; exit 1; }
running() { systemctl is-active --quiet flownt-bridge; }

# Installed version: the running bridge knows best (/healthz is open on loopback);
# the file written by the installer is the fallback while the service is down.
HEALTH="$(curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/healthz" 2>/dev/null || true)"
CURRENT="$(printf '%s' "$HEALTH" | sed -n 's/.*"bridge_version": *"\([^"]*\)".*/\1/p')"
[ -n "$CURRENT" ] || CURRENT="$(cat "$VERSION_FILE" 2>/dev/null || true)"
CURRENT="${CURRENT#v}"

TAG="$(curl -fsSLI --max-time 20 -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" 2>/dev/null | sed -n 's#.*/releases/tag/##p' || true)"
[ -n "$TAG" ] || { log "Release lookup failed (no network?). Trying again tomorrow."; exit 0; }
if [ "${TAG#v}" = "$CURRENT" ]; then log "Up to date (${TAG})."; exit 0; fi

# Never interrupt a print: the restart would drop monitoring and an open camera stream.
if printf '%s' "$HEALTH" | grep -Eq '"status": *"(printing|paused)"'; then
  log "Update to ${TAG} available, but a print is running. Trying again tomorrow."
  exit 0
fi

log "Updating ${CURRENT:-unknown} -> ${TAG} ..."
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
curl -fsSL --max-time 900 "${BASE_URL}/${ASSET}" -o "$BIN.tmp" || fail "download of ${ASSET} failed."
SUMS="$(curl -fsSL --max-time 60 "${BASE_URL}/SHA256SUMS")" || fail "SHA256SUMS for ${TAG} not found."
EXPECTED="$(printf '%s\n' "$SUMS" | awk -v f="$ASSET" '$2 == f || $2 == "*" f { print tolower($1); exit }')"
[ -n "$EXPECTED" ] || fail "no entry for ${ASSET} in SHA256SUMS."
ACTUAL="$(sha256sum "$BIN.tmp" | awk '{ print tolower($1) }')"
[ "$ACTUAL" = "$EXPECTED" ] || fail "checksum mismatch for ${ASSET} (expected ${EXPECTED}, got ${ACTUAL}). Nothing changed."
chmod +x "$BIN.tmp"

cp -p "$BIN" "$BIN.prev"
mv "$BIN.tmp" "$BIN"
systemctl restart flownt-bridge
# Type=simple is "active" right after restart even if the binary dies a moment later.
sleep 3
if running && sleep 5 && running; then
  printf '%s\n' "$TAG" > "$VERSION_FILE"
  log "Updated to ${TAG}."
  exit 0
fi
log "ERROR: the bridge does not run after the update to ${TAG}. Restoring the previous version."
journalctl -u flownt-bridge -n 20 --no-pager 2>/dev/null || true
mv "$BIN.prev" "$BIN"
systemctl restart flownt-bridge
sleep 3
if running; then log "Previous version restored and running. Please report: https://github.com/${REPO}/issues"
else log "ERROR: the previous version does not start either. Check: journalctl -u flownt-bridge -n 50"; fi
exit 1
EOF
  sed -i -e "s#@REPO@#${REPO}#g" -e "s#@ASSET@#${ASSET}#g" "$UPDATER"
  chmod 755 "$UPDATER"
}

install_update_timer() {
  [ "$PLATFORM" = "linux" ] && [ "$(id -u)" = "0" ] || return 0
  if [ "${FLOWNT_AUTO_UPDATE:-1}" = "0" ]; then
    if [ -f /etc/systemd/system/flownt-bridge-update.timer ]; then
      systemctl disable --now flownt-bridge-update.timer 2>/dev/null || true
      rm -f /etc/systemd/system/flownt-bridge-update.timer /etc/systemd/system/flownt-bridge-update.service /opt/flownt-bridge/update.sh
      systemctl daemon-reload
      say "Automatische Updates abgeschaltet."
    fi
    AUTO_UPDATE_HINT="aus (einschalten: Installer mit FLOWNT_AUTO_UPDATE=1 erneut ausführen)"
    return 0
  fi
  write_updater
  cat > /etc/systemd/system/flownt-bridge-update.service <<EOF
[Unit]
Description=Flownt Bridge — Update auf das neueste Release
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$UPDATER
SyslogIdentifier=flownt-bridge-update
EOF
  cat > /etc/systemd/system/flownt-bridge-update.timer <<EOF
[Unit]
Description=Flownt Bridge — tägliche Update-Prüfung

[Timer]
OnCalendar=*-*-* 04:00:00
RandomizedDelaySec=2h
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  if ! systemctl enable --now flownt-bridge-update.timer >/dev/null 2>&1; then
    say "${YELLOW}⚠ Update-Timer konnte nicht aktiviert werden${NC} (systemctl status flownt-bridge-update.timer). Die Bridge läuft trotzdem."
    AUTO_UPDATE_HINT="Timer nicht aktiv, siehe Hinweis oben"
    return 0
  fi
  say "${GREEN}✓ Automatische Updates eingerichtet${NC} (täglich zwischen 4 und 6 Uhr, nie während eines Drucks)"
  AUTO_UPDATE_HINT="täglich 4–6 Uhr · Log: journalctl -u flownt-bridge-update · aus: FLOWNT_AUTO_UPDATE=0"
}

# ── 4) Autostart + start ──────────────────────────────────────────────────────
install_macos() {
  PLIST="$HOME/Library/LaunchAgents/app.flownt.bridge.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>app.flownt.bridge</string>
  <key>ProgramArguments</key><array><string>$BIN</string><string>--log-file</string><string>$INSTALL_DIR/bridge.log</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$INSTALL_DIR/bridge.stdout.log</string>
  <key>StandardErrorPath</key><string>$INSTALL_DIR/bridge.stdout.log</string>
</dict></plist>
EOF
  # The bridge writes bridge.log itself and rotates it (5 MB × 3); launchd only catches
  # output from before logging starts (e.g. a crash on startup) in bridge.stdout.log.
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load "$PLIST"
  say "${GREEN}✓ Autostart eingerichtet${NC} (launchd, startet bei Anmeldung)"
  RUN_HINT="launchctl unload $PLIST   # stoppen"
  LOG_HINT="tail -f $INSTALL_DIR/bridge.log"
  STATUS_HINT="launchctl list | grep app.flownt.bridge"
}

# Settings for the service (see header). Values are double-quoted for systemd.
write_env_file() {
  local VAR VAL ESC OLD_UMASK
  OLD_UMASK="$(umask)"; umask 077   # the file may hold the admin password
  for VAR in FLOWNT_BRIDGE_HOST FLOWNT_BRIDGE_ADMIN_PASSWORD FLOWNT_ALLOWED_ORIGINS FLOWNT_EDGE_URL FLOWNT_BRIDGE_ALLOWED_HOSTS FLOWNT_AUTO_UPDATE; do
    VAL="${!VAR:-}"
    [ -z "$VAL" ] && continue
    touch "$ENV_FILE"
    { grep -v "^${VAR}=" "$ENV_FILE" || true; } > "$ENV_FILE.tmp"
    ESC="$(printf '%s' "$VAL" | sed -e 's/[\\"$`]/\\&/g')"
    printf '%s="%s"\n' "$VAR" "$ESC" >> "$ENV_FILE.tmp"
    mv "$ENV_FILE.tmp" "$ENV_FILE"; chmod 600 "$ENV_FILE"
  done
  umask "$OLD_UMASK"
}

install_linux() {
  write_env_file
  local UNIT SVC_USER
  UNIT="[Unit]
Description=Flownt Bridge — 3D-Drucker Monitoring & Etikettendruck
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$BIN
Restart=always
RestartSec=15
SyslogIdentifier=flownt-bridge
Environment=NODE_ENV=production
EnvironmentFile=-$ENV_FILE"
  if [ "$(id -u)" = "0" ]; then
    # Root/Pi → system service
    SVC_USER="${SUDO_USER:-$(getent passwd | awk -F: '$3>=1000 && $3<65534 && $6 ~ /^\/home/ {print $1; exit}')}"
    SVC_USER="${SVC_USER:-pi}"
    printf '%s\nUser=%s\n\n[Install]\nWantedBy=multi-user.target\n' "$UNIT" "$SVC_USER" \
      > /etc/systemd/system/flownt-bridge.service
    systemctl daemon-reload
    systemctl enable flownt-bridge
    # restart instead of enable --now: also restarts an already running service (update
    # case), so the new binary takes effect immediately
    systemctl restart flownt-bridge
    say "${GREEN}✓ Autostart eingerichtet${NC} (systemd System-Service als '$SVC_USER')"
    install_update_timer
    SYSTEMCTL=(systemctl); JOURNALCTL=(journalctl)
    RUN_HINT="sudo systemctl stop flownt-bridge"
    LOG_HINT="journalctl -fu flownt-bridge"
    STATUS_HINT="systemctl status flownt-bridge"
  else
    # Non-root → user service
    mkdir -p "$HOME/.config/systemd/user"
    printf '%s\n\n[Install]\nWantedBy=default.target\n' "$UNIT" \
      > "$HOME/.config/systemd/user/flownt-bridge.service"
    systemctl --user daemon-reload
    systemctl --user enable flownt-bridge
    systemctl --user restart flownt-bridge   # restart instead of enable --now, see above
    loginctl enable-linger "$(id -un)" 2>/dev/null || true   # keep running without an active login
    say "${GREEN}✓ Autostart eingerichtet${NC} (systemd User-Service)"
    SYSTEMCTL=(systemctl --user); JOURNALCTL=(journalctl --user)
    RUN_HINT="systemctl --user stop flownt-bridge"
    LOG_HINT="journalctl --user -fu flownt-bridge"
    STATUS_HINT="systemctl --user status flownt-bridge"
  fi
}

# ── 5) Did the service actually start? ────────────────────────────────────────
# systemd reports a Type=simple unit as active right after `restart` even if the
# binary dies a moment later (then "activating (auto-restart)"), so check twice.
service_running() {
  if [ "$PLATFORM" = "macos" ]; then
    local PID
    PID="$(launchctl list 2>/dev/null | awk -v l="app.flownt.bridge" '$3 == l { print $1 }')"
    [ -n "$PID" ] && [ "$PID" != "-" ]
  else
    "${SYSTEMCTL[@]}" is-active --quiet flownt-bridge
  fi
}

wait_for_service() {
  sleep 2
  if service_running; then
    sleep 3
    service_running && return 0
  fi
  say ""
  say "${RED}✗ Die Bridge läuft nach dem Start nicht.${NC} Letzte Log-Zeilen:"
  say ""
  if [ "$PLATFORM" = "macos" ]; then
    tail -n 20 "$INSTALL_DIR/bridge.stdout.log" "$INSTALL_DIR/bridge.log" 2>/dev/null || true
  else
    "${JOURNALCTL[@]}" -u flownt-bridge -n 20 --no-pager 2>/dev/null || true
  fi
  say ""
  say "  Status:  ${STATUS_HINT}"
  say "  Logs:    ${LOG_HINT}"
  say "  Hilfe:   https://github.com/${REPO}/issues"
  exit 1
}

# ── 6) Address + summary ──────────────────────────────────────────────────────
print_summary() {
  local IP="localhost" LAN=0
  if [ "$PLATFORM" = "linux" ] && ! is_loopback_host "$(env_get FLOWNT_BRIDGE_HOST)"; then
    LAN=1; IP="$(hostname -I 2>/dev/null | awk '{print $1}')"; IP="${IP:-localhost}"
  fi
  say ""
  say "${GREEN}${BOLD}✓ Flownt Bridge läuft!${NC}"
  say ""
  say "  Web-Oberfläche:  ${BOLD}http://${IP}:${PORT}${NC}"
  say "  Dort wählst du, was diese Bridge tun soll (Drucker überwachen / Etiketten drucken)."
  say "  Logs:            ${LOG_HINT}"
  say "  Stoppen:         ${RUN_HINT}"
  [ -z "${AUTO_UPDATE_HINT:-}" ] || say "  Updates:         ${AUTO_UPDATE_HINT}"
  if [ "$FFMPEG_HINT" = "1" ]; then
    say ""
    if [ "$PLATFORM" = "macos" ]; then
      say "  ${YELLOW}Für die Kamera von X1/P2/H2/X2 fehlt FFmpeg:${NC} brew install ffmpeg (siehe CAMERA.md)"
    else
      say "  ${YELLOW}Für die Kamera von X1/P2/H2/X2 fehlt FFmpeg:${NC} sudo apt update && sudo apt install -y ffmpeg (siehe CAMERA.md)"
    fi
  fi
  if [ "$PLATFORM" = "linux" ] && [ "$LAN" = "0" ]; then
    say ""
    say "  ${YELLOW}Die Oberfläche ist nur auf diesem Gerät erreichbar (127.0.0.1).${NC} Von einem anderen Rechner:"
    say "    ssh -L ${PORT}:127.0.0.1:${PORT} $(id -un)@$(hostname)   →   http://localhost:${PORT}"
    say "  Oder fürs ganze Heimnetz freigeben (mit Passwort):"
    say "    ${INSTALLER_CMD}"
  elif [ "$LAN" = "1" ] && ! env_has FLOWNT_BRIDGE_ADMIN_PASSWORD; then
    say ""
    say "  ${YELLOW}Achtung: FLOWNT_BRIDGE_HOST ohne FLOWNT_BRIDGE_ADMIN_PASSWORD wird ignoriert${NC} — die Bridge lauscht nur auf 127.0.0.1. Passwort setzen, dann ist sie im Netzwerk erreichbar."
  fi
  say ""
}

main() {
  say ""
  say "${BOLD}=== Flownt Bridge Installer ===${NC}"
  say ""
  detect_platform
  resolve_release
  resolve_paths
  ask_network_access
  ask_auto_update
  check_network_settings
  download_binary
  install_ffmpeg
  if [ "$PLATFORM" = "macos" ]; then
    install_macos
  else
    install_linux
  fi
  wait_for_service
  print_summary
}

main "$@"
