#!/usr/bin/env bash
# Installs and configures the Achilles staging host layout, config, volume, firewall, and systemd units (plan W1-10).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SYSTEMD_DIR="${ACHILLES_SYSTEMD_DIR:-/etc/systemd/system}"
SEAWEEDFS_IMAGE="chrislusf/seaweedfs:3.97"

dry_run=0
start_deploy=0
opt_host=""
opt_lan_cidr=""
opt_lan_iface=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=1 ;;
    --start) start_deploy=1 ;;
    --host)
      [ $# -ge 2 ] || stg_die "--host requires a value"
      opt_host="$2"; shift
      ;;
    --lan-cidr)
      [ $# -ge 2 ] || stg_die "--lan-cidr requires a value"
      opt_lan_cidr="$2"; shift
      ;;
    --lan-iface)
      [ $# -ge 2 ] || stg_die "--lan-iface requires a value"
      opt_lan_iface="$2"; shift
      ;;
    -h|--help)
      cat >&2 <<'EOF'
usage: install.sh [--dry-run] [--start] [--host IP] [--lan-cidr CIDR] [--lan-iface IFACE]
EOF
      exit 0
      ;;
    *)
      stg_die "unknown argument: $1"
      ;;
  esac
  shift
done

[ "$dry_run" -eq 1 ] || [ "$(id -u)" -eq 0 ] || stg_die "install.sh must run as root (pass --dry-run to preview without root)"

env_get() {
  [ -r "$STG_ENV_FILE" ] || return 0
  sed -n "s/^${1}=//p" "$STG_ENV_FILE" | head -n1
}

format_https_origin() {
  local host="$1" port="$2"
  if [ "$port" = "443" ]; then
    printf 'https://%s\n' "$host"
  else
    printf 'https://%s:%s\n' "$host" "$port"
  fi
}

detect_default_iface() {
  ip -4 route show default 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") { print $(i + 1); exit }}'
}

detect_iface_ip() {
  local iface="$1"
  ip -4 -o addr show dev "$iface" scope global 2>/dev/null | awk '{split($4, a, "/"); print a[1]; exit}'
}

detect_iface_cidr() {
  local iface="$1" cidr
  cidr="$(ip -4 route show dev "$iface" proto kernel scope link 2>/dev/null | awk '/\// { print $1; exit }')"
  if [ -z "$cidr" ]; then
    cidr="$(ip -4 route show dev "$iface" scope link 2>/dev/null | awk '/\// { print $1; exit }')"
  fi
  printf '%s\n' "$cidr"
}

run_action() {
  local desc="$1"
  shift
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] %s\n' "$desc"
  else
    "$@"
    stg_log "$desc"
  fi
}

ufw_allow_quiet() {
  ufw "$@" >/dev/null
}

ensure_env_defaults() {
  local names=(ACHILLES_LIVEKIT_API_KEY ACHILLES_LIVEKIT_API_SECRET ACHILLES_LIVEKIT_UID)
  local missing=() name val
  if [ ! -r "$STG_ENV_FILE" ]; then
    if [ "$dry_run" -eq 1 ]; then
      printf '[dry-run] append default env vars to %s: %s\n' "$STG_ENV_FILE" "${names[*]}"
      return 0
    fi
    stg_die "$STG_ENV_FILE is missing or unreadable"
  fi
  for name in "${names[@]}"; do
    if grep -q -- "^${name}=" "$STG_ENV_FILE"; then
      val="$(env_get "$name")"
      [ -n "$val" ] || stg_die "$name is empty in $STG_ENV_FILE"
    else
      missing+=("$name")
    fi
  done
  [ "${#missing[@]}" -gt 0 ] || return 0
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] append missing env vars to %s: %s\n' "$STG_ENV_FILE" "${missing[*]}"
    return 0
  fi
  (
    umask 077
    {
      cat "$STG_ENV_FILE"
      # Add a separating newline when the existing file is non-empty and lacks one.
      if [ -s "$STG_ENV_FILE" ] && [ -n "$(tail -c1 "$STG_ENV_FILE")" ]; then
        printf '\n'
      fi
      for name in "${missing[@]}"; do
        case "$name" in
          ACHILLES_LIVEKIT_API_KEY) val="API$(openssl rand -hex 12)" ;;
          ACHILLES_LIVEKIT_API_SECRET) val="$(openssl rand -hex 32)" ;;
          ACHILLES_LIVEKIT_UID) val="10003" ;;
        esac
        printf '%s=%s\n' "$name" "$val"
      done
    } >"$STG_ENV_FILE.tmp"
    chmod 600 "$STG_ENV_FILE.tmp"
    chown root:root "$STG_ENV_FILE.tmp"
    mv -f "$STG_ENV_FILE.tmp" "$STG_ENV_FILE"
  )
  stg_log "appended missing env vars to $STG_ENV_FILE (${missing[*]})"
}

# Resolve network settings from CLI flags, existing env file, or the default-route interface.
default_iface=""
if [ -z "$opt_lan_iface" ] || [ -z "$opt_host" ] || [ -z "$opt_lan_cidr" ]; then
  default_iface="$(detect_default_iface || true)"
fi

lan_iface="${opt_lan_iface:-${default_iface}}"
host="${opt_host:-}"
lan_cidr="${opt_lan_cidr:-}"

if [ -z "$host" ] && [ -n "$lan_iface" ]; then
  host="$(detect_iface_ip "$lan_iface" || true)"
fi
if [ -z "$lan_cidr" ] && [ -n "$lan_iface" ]; then
  lan_cidr="$(detect_iface_cidr "$lan_iface" || true)"
fi

# 1. Directory layout
run_action "create $STG_HOME (755, root:root)" install -d -m 755 -o root -g root "$STG_HOME"
run_action "create $STG_HOME/bin (755, root:root)" install -d -m 755 -o root -g root "$STG_HOME/bin"
run_action "create $STG_STATE (700, root:root)" install -d -m 700 -o root -g root "$STG_STATE"
run_action "create $STG_ETC (700, root:root)" install -d -m 700 -o root -g root "$STG_ETC"
run_action "create $STG_BACKUPS (700, root:root)" install -d -m 700 -o root -g root "$STG_BACKUPS"

# 2. Clone repo if missing
if [ -d "$STG_REPO/.git" ]; then
  stg_log "repo already present at $STG_REPO (keeping existing checkout)"
else
  run_action "clone $STG_REPO_URL into $STG_REPO (--filter=blob:none)" \
    git clone --filter=blob:none "$STG_REPO_URL" "$STG_REPO"
fi

# 3. Write staging.env only if absent, then ensure new defaults exist
app_port="8443"
s3_port="8444"
s3_bucket="achilles-staging"
s3_region="us-east-1"
sw_uid="10002"
lk_uid="10003"

if [ -f "$STG_ENV_FILE" ]; then
  stg_log "env file already present at $STG_ENV_FILE (keeping existing secrets and config)"
  host="$(env_get ACHILLES_STAGING_HOST)"; host="${host:-$opt_host}"
  lan_cidr="$(env_get ACHILLES_LAN_CIDR)"; lan_cidr="${lan_cidr:-$opt_lan_cidr}"
  lan_iface="$(env_get ACHILLES_LAN_IFACE)"; lan_iface="${lan_iface:-$opt_lan_iface}"
  app_port="$(env_get ACHILLES_APP_PORT)"; app_port="${app_port:-8443}"
  s3_port="$(env_get ACHILLES_S3_PORT)"; s3_port="${s3_port:-8444}"
  sw_uid="$(env_get ACHILLES_SEAWEEDFS_UID)"; sw_uid="${sw_uid:-10002}"
  lk_uid="$(env_get ACHILLES_LIVEKIT_UID)"; lk_uid="${lk_uid:-10003}"
else
  [ -n "$host" ] || stg_die "could not determine host IPv4 address; pass --host <ip>"
  [ -n "$lan_cidr" ] || stg_die "could not determine LAN CIDR; pass --lan-cidr <cidr>"
  [ -n "$lan_iface" ] || stg_die "could not determine LAN interface; pass --lan-iface <iface>"

  web_origin="$(format_https_origin "$host" "$app_port")"
  s3_public_endpoint="$(format_https_origin "$host" "$s3_port")"

  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] write %s (600, root:root) with generated secrets and host=%s lan_iface=%s lan_cidr=%s web_origin=%s s3_public_endpoint=%s\n' \
      "$STG_ENV_FILE" "$host" "$lan_iface" "$lan_cidr" "$web_origin" "$s3_public_endpoint"
  else
    pg_pass="$(openssl rand -hex 32)"
    s3_key_id="$(openssl rand -hex 16)"
    s3_secret="$(openssl rand -hex 32)"
    (
      umask 077
      cat >"$STG_ENV_FILE.tmp" <<EOF
POSTGRES_PASSWORD=${pg_pass}
ACHILLES_S3_ACCESS_KEY_ID=${s3_key_id}
ACHILLES_S3_SECRET_ACCESS_KEY=${s3_secret}
ACHILLES_S3_BUCKET=${s3_bucket}
ACHILLES_S3_REGION=${s3_region}
ACHILLES_STAGING_HOST=${host}
ACHILLES_APP_PORT=${app_port}
ACHILLES_S3_PORT=${s3_port}
ACHILLES_WEB_ORIGIN=${web_origin}
ACHILLES_S3_PUBLIC_ENDPOINT=${s3_public_endpoint}
ACHILLES_LAN_CIDR=${lan_cidr}
ACHILLES_LAN_IFACE=${lan_iface}
ACHILLES_SEAWEEDFS_UID=${sw_uid}
EOF
      chmod 600 "$STG_ENV_FILE.tmp"
      chown root:root "$STG_ENV_FILE.tmp"
      mv -f "$STG_ENV_FILE.tmp" "$STG_ENV_FILE"
    )
    stg_log "wrote $STG_ENV_FILE (600, host=$host, lan_iface=$lan_iface, lan_cidr=$lan_cidr)"
  fi
fi

ensure_env_defaults

# 4. Render seaweedfs-s3.json and livekit.yaml from staging.env
s3_cfg_file="$STG_ETC/seaweedfs-s3.json"
if [ "$dry_run" -eq 1 ]; then
  printf '[dry-run] render %s (600, owner %s:%s) from %s\n' "$s3_cfg_file" "$sw_uid" "$sw_uid" "$STG_ENV_FILE"
else
  s3_key_id="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"
  s3_secret="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"
  sw_uid="$(env_get ACHILLES_SEAWEEDFS_UID)"; sw_uid="${sw_uid:-10002}"
  [ -n "$s3_key_id" ] || stg_die "ACHILLES_S3_ACCESS_KEY_ID missing in $STG_ENV_FILE"
  [ -n "$s3_secret" ] || stg_die "ACHILLES_S3_SECRET_ACCESS_KEY missing in $STG_ENV_FILE"

  (
    umask 077
    # The keys reach jq through its environment, never its argv (visible in ps).
    S3_KEY_ID="$s3_key_id" S3_SECRET="$s3_secret" jq -n '{
      identities: [
        {
          name: "achilles-staging",
          credentials: [
            { accessKey: env.S3_KEY_ID, secretKey: env.S3_SECRET }
          ],
          actions: ["Admin", "Read", "List", "Tagging", "Write"]
        }
      ]
    }' >"$s3_cfg_file.tmp"
    chmod 600 "$s3_cfg_file.tmp"
    chown "${sw_uid}:${sw_uid}" "$s3_cfg_file.tmp"
    mv -f "$s3_cfg_file.tmp" "$s3_cfg_file"
  )
  stg_log "rendered $s3_cfg_file (600, owner ${sw_uid}:${sw_uid})"
fi

lk_cfg_file="$STG_ETC/livekit.yaml"
if [ "$dry_run" -eq 1 ]; then
  printf '[dry-run] render %s (600, owner %s:%s) from %s\n' "$lk_cfg_file" "$lk_uid" "$lk_uid" "$STG_ENV_FILE"
else
  lk_host="$(env_get ACHILLES_STAGING_HOST)"
  lk_key="$(env_get ACHILLES_LIVEKIT_API_KEY)"
  lk_secret="$(env_get ACHILLES_LIVEKIT_API_SECRET)"
  lk_uid="$(env_get ACHILLES_LIVEKIT_UID)"
  [ -n "$lk_host" ] || stg_die "ACHILLES_STAGING_HOST missing in $STG_ENV_FILE"
  [ -n "$lk_key" ] || stg_die "ACHILLES_LIVEKIT_API_KEY missing in $STG_ENV_FILE"
  [ -n "$lk_secret" ] || stg_die "ACHILLES_LIVEKIT_API_SECRET missing in $STG_ENV_FILE"
  [ -n "$lk_uid" ] || stg_die "ACHILLES_LIVEKIT_UID missing in $STG_ENV_FILE"

  (
    umask 077
    # Credentials reach jq through its environment, never its argv (visible in ps).
    LK_HOST="$lk_host" LK_KEY="$lk_key" LK_SECRET="$lk_secret" jq -n '{
      port: 7880,
      rtc: {
        node_ip: env.LK_HOST,
        use_external_ip: false,
        tcp_port: 7881,
        udp_port: 7882
      },
      keys: {
        (env.LK_KEY): env.LK_SECRET
      },
      webhook: {
        api_key: env.LK_KEY,
        urls: ["http://server:8080/internal/webhooks/livekit"]
      }
    }' >"$lk_cfg_file.tmp"
    chmod 600 "$lk_cfg_file.tmp"
    chown "${lk_uid}:${lk_uid}" "$lk_cfg_file.tmp"
    mv -f "$lk_cfg_file.tmp" "$lk_cfg_file"
  )
  stg_log "rendered $lk_cfg_file (600, owner ${lk_uid}:${lk_uid})"
fi

# 5. Pre-create SeaweedFS data volume and chown to ACHILLES_SEAWEEDFS_UID
sw_vol="${STG_PROJECT}_seaweedfs-data"
if [ "$dry_run" -eq 1 ]; then
  printf '[dry-run] ensure docker volume %s with labels com.docker.compose.project=%s com.docker.compose.volume=seaweedfs-data\n' \
    "$sw_vol" "$STG_PROJECT"
  printf '[dry-run] chown -R %s:%s /data && chmod 700 /data inside %s as root\n' \
    "$sw_uid" "$sw_uid" "$SEAWEEDFS_IMAGE"
else
  if ! docker volume inspect "$sw_vol" >/dev/null 2>&1; then
    docker volume create \
      --label "com.docker.compose.project=${STG_PROJECT}" \
      --label "com.docker.compose.volume=seaweedfs-data" \
      "$sw_vol" >/dev/null
    stg_log "created volume $sw_vol"
  else
    stg_log "volume $sw_vol already exists"
  fi
  docker run --rm --user 0:0 --entrypoint /bin/sh -v "${sw_vol}:/data" "$SEAWEEDFS_IMAGE" \
    -c "chown -R ${sw_uid}:${sw_uid} /data && chmod 700 /data"
  stg_log "set ownership ${sw_uid}:${sw_uid} mode 700 on volume $sw_vol"
fi

# 6. Install scripts from current repo's deploy/staging/bin/, then the units that run them. Every
# step that can fail on bad config (staging.env, the rendered files, the volume) has already run, so
# a failed run never leaves new scripts beside old units.
for script in "$SRC_DIR"/bin/*.sh; do
  [ -f "$script" ] || continue
  base="$(basename "$script")"
  run_action "install script $STG_HOME/bin/$base (755)" \
    install -m 755 -o root -g root "$script" "$STG_HOME/bin/$base"
done

# 7. Install systemd units
run_action "ensure systemd directory $SYSTEMD_DIR" install -d -m 755 -o root -g root "$SYSTEMD_DIR"
for unit in "$SRC_DIR"/systemd/*.service "$SRC_DIR"/systemd/*.timer; do
  [ -f "$unit" ] || continue
  base="$(basename "$unit")"
  run_action "install unit $SYSTEMD_DIR/$base (644)" \
    install -m 644 -o root -g root "$unit" "$SYSTEMD_DIR/$base"
done

run_action "reload systemd daemon" systemctl daemon-reload
run_action "enable achilles-staging-firewall.service" \
  systemctl enable achilles-staging-firewall.service
run_action "reload or restart achilles-staging-firewall.service" \
  systemctl reload-or-restart achilles-staging-firewall.service
run_action "enable and start achilles-staging-backup.timer" \
  systemctl enable --now achilles-staging-backup.timer

# 8. Add UFW rule for the record (Docker bypasses ufw; firewall.sh enforces DOCKER-USER)
if command -v ufw >/dev/null 2>&1; then
  run_action "add ufw rule allowing ${lan_cidr} to tcp ${app_port},${s3_port}" \
    ufw_allow_quiet allow from "$lan_cidr" to any port "${app_port},${s3_port}" proto tcp
  run_action "add ufw rule allowing ${lan_cidr} to tcp 7881" \
    ufw_allow_quiet allow from "$lan_cidr" to any port 7881 proto tcp
  run_action "add ufw rule allowing ${lan_cidr} to udp 7882" \
    ufw_allow_quiet allow from "$lan_cidr" to any port 7882 proto udp
else
  stg_log "ufw not installed; skipping ufw allow rule"
fi

# 9. Deploy timer is enabled/started only with --start
if [ "$start_deploy" -eq 1 ]; then
  run_action "enable and start achilles-staging-deploy.timer" \
    systemctl enable --now achilles-staging-deploy.timer
else
  stg_log "deploy timer installed but not started (run registry login, then rerun with --start or enable achilles-staging-deploy.timer)"
fi
