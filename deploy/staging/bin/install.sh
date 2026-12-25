#!/usr/bin/env bash
# Installs and configures the Achilles staging host layout, config, volume, firewall, and systemd units (plan W1-10).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
# shellcheck source=media.sh
. "$(dirname "$0")/media.sh"

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SYSTEMD_DIR="${ACHILLES_SYSTEMD_DIR:-/etc/systemd/system}"
SEAWEEDFS_IMAGE="chrislusf/seaweedfs:3.97@sha256:bb05d66d2963b1cc48073190781c3dd29e2c4c88a2ae2986bf58e38c86d89c6e"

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

if [ "$dry_run" -eq 0 ]; then
  command -v python3 >/dev/null 2>&1 || stg_die "python3 is required for staging scripts"
  command -v jq >/dev/null 2>&1 || stg_die "jq is required for staging scripts"
fi

# External S3 mode (docs/staging.md, "External S3 (Cloudflare R2)"): staging.env sets an
# ACHILLES_S3_ENDPOINT other than the local SeaweedFS URL. Unset means local mode, exactly
# as before. Validated below, before any file is touched.
external_s3=0

# Validate ACHILLES_LIVEKIT_EGRESS_ENABLED, ACHILLES_RECORDER_ENABLED, and ACHILLES_RECORDING_BACKEND before touching any directory or file.
egress_enabled=""
recorder_enabled=""
recording_backend=""
if [ -f "$STG_ENV_FILE" ]; then
  [ -r "$STG_ENV_FILE" ] || stg_die "$STG_ENV_FILE is unreadable"
  egress_enabled="$(env_get ACHILLES_LIVEKIT_EGRESS_ENABLED)"
  case "$egress_enabled" in
    ""|false|true) ;;
    *) stg_die "invalid ACHILLES_LIVEKIT_EGRESS_ENABLED in $STG_ENV_FILE: expected empty, false, or true" ;;
  esac
  recorder_enabled="$(env_get ACHILLES_RECORDER_ENABLED)"
  case "$recorder_enabled" in
    ""|false|true) ;;
    *) stg_die "invalid ACHILLES_RECORDER_ENABLED in $STG_ENV_FILE: expected empty, false, or true" ;;
  esac
  recording_backend="$(env_get ACHILLES_RECORDING_BACKEND)"
  case "$recording_backend" in
    ""|egress|rust) ;;
    *) stg_die "invalid ACHILLES_RECORDING_BACKEND in $STG_ENV_FILE: expected empty, egress, or rust" ;;
  esac
  if [ "$recorder_enabled" = "true" ]; then
    [ -n "$(env_get ACHILLES_RECORDER_IMAGE)" ] \
      || stg_die "ACHILLES_RECORDER_ENABLED=true requires ACHILLES_RECORDER_IMAGE in $STG_ENV_FILE"
    for rec_var in ACHILLES_RECORDER_CAPTURE_CPUS ACHILLES_RECORDER_COMPOSE_CPUS; do
      rec_val="$(env_get "$rec_var")"
      [ -n "$rec_val" ] || continue
      { [[ "$rec_val" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk -v v="$rec_val" 'BEGIN { exit !(v > 0) }'; } \
        || stg_die "invalid $rec_var in $STG_ENV_FILE: $rec_val"
    done
    for rec_var in ACHILLES_RECORDER_CAPTURE_MEM_LIMIT ACHILLES_RECORDER_COMPOSE_MEM_LIMIT; do
      rec_val="$(env_get "$rec_var")"
      [ -n "$rec_val" ] || continue
      [[ "$rec_val" =~ ^[1-9][0-9]*[bBkKmMgG]?$ ]] \
        || stg_die "invalid $rec_var in $STG_ENV_FILE: $rec_val"
    done
    rec_uid_check="$(env_get ACHILLES_RECORDER_UID)"
    if [ -n "$rec_uid_check" ]; then
      [[ "$rec_uid_check" =~ ^[0-9]+$ ]] \
        || stg_die "invalid ACHILLES_RECORDER_UID in $STG_ENV_FILE: $rec_uid_check"
    fi
  fi
  if [ "$recording_backend" = "rust" ]; then
    [ "$recorder_enabled" = "true" ] \
      || stg_die "ACHILLES_RECORDING_BACKEND=rust requires ACHILLES_RECORDER_ENABLED=true in $STG_ENV_FILE"
    stg_xtrace_off
    [ -n "$(env_get ACHILLES_RECORDING_LOG_KEY)" ] \
      || stg_die "ACHILLES_RECORDING_BACKEND=rust requires ACHILLES_RECORDING_LOG_KEY in $STG_ENV_FILE"
    stg_xtrace_restore
  fi
  # Validate egress tuning now, before any file is rendered below: an invalid value must
  # exit without leaving partially rendered config behind (empty means the render default).
  for egress_var in ACHILLES_EGRESS_CPUS ACHILLES_EGRESS_ENCODER_THREADS ACHILLES_EGRESS_MAX_MEMORY; do
    egress_val="$(env_get "$egress_var")"
    [ -n "$egress_val" ] || continue
    case "$egress_var" in
      ACHILLES_EGRESS_ENCODER_THREADS)
        { [[ "$egress_val" =~ ^[0-9]+$ ]] && [ "$egress_val" -gt 0 ]; } || stg_die "invalid $egress_var in $STG_ENV_FILE: $egress_val" ;;
      *)
        { [[ "$egress_val" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk -v v="$egress_val" 'BEGIN { exit !(v > 0) }'; } || stg_die "invalid $egress_var in $STG_ENV_FILE: $egress_val" ;;
    esac
  done
  wait_min="$(env_get ACHILLES_MEDIA_WAIT_MINUTES)"
  if [ -n "$wait_min" ]; then
    [[ "$wait_min" =~ ^(0|[1-9][0-9]{0,5})$ ]] || stg_die "invalid ACHILLES_MEDIA_WAIT_MINUTES in $STG_ENV_FILE: $wait_min"
  fi
  # External S3 needs the whole key pair, bucket, region and public endpoint in staging.env
  # (use-external-s3.sh writes them); refuse now, naming only the missing name, never a value.
  s3_endpoint_now="$(env_get ACHILLES_S3_ENDPOINT)"
  case "$s3_endpoint_now" in
    */) stg_die "invalid ACHILLES_S3_ENDPOINT in $STG_ENV_FILE: remove the trailing slash (use-external-s3.sh writes it without one)" ;;
  esac
  s3_endpoint_now="${s3_endpoint_now%/}"
  if [ -n "$s3_endpoint_now" ] && [ "$s3_endpoint_now" != "http://seaweedfs:8333" ]; then
    external_s3=1
    [[ "$s3_endpoint_now" =~ ^https?:// ]] \
      || stg_die "invalid ACHILLES_S3_ENDPOINT in $STG_ENV_FILE: expected an http(s) endpoint (or unset for local SeaweedFS)"
    stg_xtrace_off
    for required_var in ACHILLES_S3_BUCKET ACHILLES_S3_REGION ACHILLES_S3_PUBLIC_ENDPOINT \
      ACHILLES_S3_ACCESS_KEY_ID ACHILLES_S3_SECRET_ACCESS_KEY; do
      [ -n "$(env_get "$required_var")" ] \
        || stg_die "external S3 mode (ACHILLES_S3_ENDPOINT is set) requires $required_var in $STG_ENV_FILE; run use-external-s3.sh or add the line, then re-run install.sh"
    done
    stg_xtrace_restore
  fi
fi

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
  if [ "$egress_enabled" = "true" ]; then
    names+=(
      ACHILLES_VALKEY_PASSWORD
      ACHILLES_VALKEY_UID
      ACHILLES_EGRESS_S3_ACCESS_KEY_ID
      ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY
      ACHILLES_EGRESS_UID
    )
  fi
  if [ "$recorder_enabled" = "true" ]; then
    names+=(
      ACHILLES_RECORDING_LOG_KEY
      ACHILLES_RECORDER_UID
    )
  fi
  local missing=() name val
  if [ ! -r "$STG_ENV_FILE" ]; then
    if [ "$dry_run" -eq 1 ]; then
      printf '[dry-run] append default env vars to %s: %s\n' "$STG_ENV_FILE" "${names[*]}"
      return 0
    fi
    stg_die "$STG_ENV_FILE is missing or unreadable"
  fi
  stg_xtrace_off
  for name in "${names[@]}"; do
    if grep -q -- "^${name}=" "$STG_ENV_FILE"; then
      val="$(env_get "$name")"
      [ -n "$val" ] || stg_die "$name is empty in $STG_ENV_FILE"
    else
      missing+=("$name")
    fi
  done
  stg_xtrace_restore
  [ "${#missing[@]}" -gt 0 ] || return 0
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] append missing env vars to %s: %s\n' "$STG_ENV_FILE" "${missing[*]}"
    return 0
  fi
  stg_xtrace_off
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
          ACHILLES_VALKEY_PASSWORD) val="$(openssl rand -hex 32)" ;;
          ACHILLES_VALKEY_UID) val="10004" ;;
          # External S3 has no scoped Egress identity, so Egress defaults to the app keys.
          ACHILLES_EGRESS_S3_ACCESS_KEY_ID)
            if [ "$external_s3" -eq 1 ]; then val="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"; else val="$(openssl rand -hex 16)"; fi ;;
          ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY)
            if [ "$external_s3" -eq 1 ]; then val="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"; else val="$(openssl rand -hex 32)"; fi ;;
          ACHILLES_EGRESS_UID) val="1001" ;;
          ACHILLES_RECORDING_LOG_KEY) val="$(openssl rand -base64 32 | tr -d '\n')" ;;
          ACHILLES_RECORDER_UID) val="10005" ;;
        esac
        printf '%s=%s\n' "$name" "$val"
      done
    } >"$STG_ENV_FILE.tmp"
    chmod 600 "$STG_ENV_FILE.tmp"
    chown root:root "$STG_ENV_FILE.tmp"
    mv -f "$STG_ENV_FILE.tmp" "$STG_ENV_FILE"
  )
  stg_xtrace_restore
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
vk_uid="10004"
eg_uid="1001"
rec_uid="10005"

if [ -f "$STG_ENV_FILE" ]; then
  stg_log "env file already present at $STG_ENV_FILE (keeping existing secrets and config)"
  host="$(env_get ACHILLES_STAGING_HOST)"; host="${host:-$opt_host}"
  lan_cidr="$(env_get ACHILLES_LAN_CIDR)"; lan_cidr="${lan_cidr:-$opt_lan_cidr}"
  lan_iface="$(env_get ACHILLES_LAN_IFACE)"; lan_iface="${lan_iface:-$opt_lan_iface}"
  app_port="$(env_get ACHILLES_APP_PORT)"; app_port="${app_port:-8443}"
  s3_port="$(env_get ACHILLES_S3_PORT)"; s3_port="${s3_port:-8444}"
  sw_uid="$(env_get ACHILLES_SEAWEEDFS_UID)"; sw_uid="${sw_uid:-10002}"
  lk_uid="$(env_get ACHILLES_LIVEKIT_UID)"; lk_uid="${lk_uid:-10003}"
  vk_uid="$(env_get ACHILLES_VALKEY_UID)"; vk_uid="${vk_uid:-10004}"
  eg_uid="$(env_get ACHILLES_EGRESS_UID)"; eg_uid="${eg_uid:-1001}"
  rec_uid="$(env_get ACHILLES_RECORDER_UID)"; rec_uid="${rec_uid:-10005}"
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
    stg_xtrace_off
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
    stg_xtrace_restore
    stg_log "wrote $STG_ENV_FILE (600, host=$host, lan_iface=$lan_iface, lan_cidr=$lan_cidr)"
  fi
fi

ensure_env_defaults

# 4. Render seaweedfs-s3.json and livekit.yaml (plus valkey.conf and egress.yaml when enabled) from staging.env
s3_cfg_file="$STG_ETC/seaweedfs-s3.json"
if [ "$external_s3" -eq 1 ]; then
  # No SeaweedFS runs in external mode, so its identities file is not rendered (or read).
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] skip rendering %s (external S3 configured in %s)\n' "$s3_cfg_file" "$STG_ENV_FILE"
  else
    stg_log "external S3 configured; not rendering $s3_cfg_file"
  fi
elif [ "$dry_run" -eq 1 ]; then
  printf '[dry-run] render %s (600, owner %s:%s) from %s\n' "$s3_cfg_file" "$sw_uid" "$sw_uid" "$STG_ENV_FILE"
else
  stg_xtrace_off
  s3_key_id="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"
  s3_secret="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"
  sw_uid="$(env_get ACHILLES_SEAWEEDFS_UID)"; sw_uid="${sw_uid:-10002}"
  [ -n "$s3_key_id" ] || stg_die "ACHILLES_S3_ACCESS_KEY_ID missing in $STG_ENV_FILE"
  [ -n "$s3_secret" ] || stg_die "ACHILLES_S3_SECRET_ACCESS_KEY missing in $STG_ENV_FILE"

  if [ "$egress_enabled" = "true" ]; then
    eg_s3_key_id="$(env_get ACHILLES_EGRESS_S3_ACCESS_KEY_ID)"
    eg_s3_secret="$(env_get ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY)"
    s3_bucket="$(env_get ACHILLES_S3_BUCKET)"; s3_bucket="${s3_bucket:-achilles-staging}"
    [ -n "$eg_s3_key_id" ] || stg_die "ACHILLES_EGRESS_S3_ACCESS_KEY_ID missing in $STG_ENV_FILE"
    [ -n "$eg_s3_secret" ] || stg_die "ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY missing in $STG_ENV_FILE"
  fi

  (
    umask 077
    # The keys reach jq through its environment, never its argv (visible in ps).
    if [ "$egress_enabled" = "true" ]; then
      S3_KEY_ID="$s3_key_id" S3_SECRET="$s3_secret" \
      EG_S3_KEY_ID="$eg_s3_key_id" EG_S3_SECRET="$eg_s3_secret" S3_BUCKET="$s3_bucket" \
      jq -n '{
        identities: [
          {
            name: "achilles-staging",
            credentials: [
              { accessKey: env.S3_KEY_ID, secretKey: env.S3_SECRET }
            ],
            actions: ["Admin", "Read", "List", "Tagging", "Write"]
          },
          {
            name: "achilles-staging-egress",
            credentials: [
              { accessKey: env.EG_S3_KEY_ID, secretKey: env.EG_S3_SECRET }
            ],
            actions: [("Write:" + env.S3_BUCKET + "/egress/*")]
          }
        ]
      }' >"$s3_cfg_file.tmp"
    else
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
    fi
    chmod 600 "$s3_cfg_file.tmp"
    chown "${sw_uid}:${sw_uid}" "$s3_cfg_file.tmp"
    mv -f "$s3_cfg_file.tmp" "$s3_cfg_file"
  )
  stg_xtrace_restore
  stg_log "rendered $s3_cfg_file (600, owner ${sw_uid}:${sw_uid})"
fi

lk_cfg_file="$STG_ETC/livekit.yaml"
if [ "$dry_run" -eq 1 ]; then
  printf '[dry-run] render %s (600, owner %s:%s) from %s\n' "$lk_cfg_file" "$lk_uid" "$lk_uid" "$STG_ENV_FILE"
else
  stg_xtrace_off
  lk_host="$(env_get ACHILLES_STAGING_HOST)"
  lk_key="$(env_get ACHILLES_LIVEKIT_API_KEY)"
  lk_secret="$(env_get ACHILLES_LIVEKIT_API_SECRET)"
  lk_uid="$(env_get ACHILLES_LIVEKIT_UID)"
  [ -n "$lk_host" ] || stg_die "ACHILLES_STAGING_HOST missing in $STG_ENV_FILE"
  [ -n "$lk_key" ] || stg_die "ACHILLES_LIVEKIT_API_KEY missing in $STG_ENV_FILE"
  [ -n "$lk_secret" ] || stg_die "ACHILLES_LIVEKIT_API_SECRET missing in $STG_ENV_FILE"
  [ -n "$lk_uid" ] || stg_die "ACHILLES_LIVEKIT_UID missing in $STG_ENV_FILE"

  if [ "$egress_enabled" = "true" ]; then
    vk_pass="$(env_get ACHILLES_VALKEY_PASSWORD)"
    [ -n "$vk_pass" ] || stg_die "ACHILLES_VALKEY_PASSWORD missing in $STG_ENV_FILE"
  fi

  (
    umask 077
    # Credentials reach jq through its environment, never its argv (visible in ps).
    # advertise_internal_ip: containers on this bridge cannot reach media at the host address.
    if [ "$egress_enabled" = "true" ]; then
      LK_HOST="$lk_host" LK_KEY="$lk_key" LK_SECRET="$lk_secret" VK_PASS="$vk_pass" jq -n '{
        port: 7880,
        rtc: {
          node_ip: env.LK_HOST,
          advertise_internal_ip: true,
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
        },
        redis: {
          address: "valkey:6379",
          password: env.VK_PASS
        }
      }' >"$lk_cfg_file.tmp"
    elif [ "$recorder_enabled" = "true" ]; then
      LK_HOST="$lk_host" LK_KEY="$lk_key" LK_SECRET="$lk_secret" jq -n '{
        port: 7880,
        rtc: {
          node_ip: env.LK_HOST,
          advertise_internal_ip: true,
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
    else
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
    fi
    chmod 600 "$lk_cfg_file.tmp"
    chown "${lk_uid}:${lk_uid}" "$lk_cfg_file.tmp"
    mv -f "$lk_cfg_file.tmp" "$lk_cfg_file"
  )
  stg_xtrace_restore
  stg_log "rendered $lk_cfg_file (600, owner ${lk_uid}:${lk_uid})"
fi

if [ "$egress_enabled" = "true" ]; then
  vk_cfg_file="$STG_ETC/valkey.conf"
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] render %s (600, owner %s:%s) from %s\n' "$vk_cfg_file" "$vk_uid" "$vk_uid" "$STG_ENV_FILE"
  else
    stg_xtrace_off
    vk_pass="$(env_get ACHILLES_VALKEY_PASSWORD)"
    vk_uid="$(env_get ACHILLES_VALKEY_UID)"; vk_uid="${vk_uid:-10004}"
    [ -n "$vk_pass" ] || stg_die "ACHILLES_VALKEY_PASSWORD missing in $STG_ENV_FILE"

    (
      umask 077
      # Bash builtin printf keeps the password out of every external command's argv.
      {
        printf 'bind 0.0.0.0\n'
        printf 'port 6379\n'
        printf 'protected-mode yes\n'
        printf 'save ""\n'
        printf 'appendonly no\n'
        printf 'maxmemory 128mb\n'
        printf 'maxmemory-policy noeviction\n'
        printf 'requirepass %s\n' "$vk_pass"
      } >"$vk_cfg_file.tmp"
      chmod 600 "$vk_cfg_file.tmp"
      chown "${vk_uid}:${vk_uid}" "$vk_cfg_file.tmp"
      mv -f "$vk_cfg_file.tmp" "$vk_cfg_file"
    )
    stg_xtrace_restore
    stg_log "rendered $vk_cfg_file (600, owner ${vk_uid}:${vk_uid})"
  fi

  eg_cfg_file="$STG_ETC/egress.yaml"
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] render %s (600, owner %s:0) from %s\n' "$eg_cfg_file" "$eg_uid" "$STG_ENV_FILE"
  else
    stg_xtrace_off
    lk_key="$(env_get ACHILLES_LIVEKIT_API_KEY)"
    lk_secret="$(env_get ACHILLES_LIVEKIT_API_SECRET)"
    vk_pass="$(env_get ACHILLES_VALKEY_PASSWORD)"
    eg_s3_key_id="$(env_get ACHILLES_EGRESS_S3_ACCESS_KEY_ID)"
    eg_s3_secret="$(env_get ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY)"
    if [ "$external_s3" -eq 1 ]; then
      # External mode has no scoped Egress identity: Egress uses the app key pair.
      eg_s3_key_id="$(env_get ACHILLES_S3_ACCESS_KEY_ID)"
      eg_s3_secret="$(env_get ACHILLES_S3_SECRET_ACCESS_KEY)"
    fi
    eg_s3_endpoint="$(env_get ACHILLES_S3_ENDPOINT)"; eg_s3_endpoint="${eg_s3_endpoint:-http://seaweedfs:8333}"
    while [ "${eg_s3_endpoint%/}" != "$eg_s3_endpoint" ]; do eg_s3_endpoint="${eg_s3_endpoint%/}"; done
    s3_region="$(env_get ACHILLES_S3_REGION)"; s3_region="${s3_region:-us-east-1}"
    s3_bucket="$(env_get ACHILLES_S3_BUCKET)"; s3_bucket="${s3_bucket:-achilles-staging}"
    eg_uid="$(env_get ACHILLES_EGRESS_UID)"; eg_uid="${eg_uid:-1001}"
    eg_cpus="$(env_get ACHILLES_EGRESS_CPUS)"; eg_cpus="${eg_cpus:-3.0}"
    eg_threads="$(env_get ACHILLES_EGRESS_ENCODER_THREADS)"; eg_threads="${eg_threads:-3}"
    eg_max_mem="$(env_get ACHILLES_EGRESS_MAX_MEMORY)"; eg_max_mem="${eg_max_mem:-2.0}"

    [ -n "$lk_key" ] || stg_die "ACHILLES_LIVEKIT_API_KEY missing in $STG_ENV_FILE"
    [ -n "$lk_secret" ] || stg_die "ACHILLES_LIVEKIT_API_SECRET missing in $STG_ENV_FILE"
    [ -n "$vk_pass" ] || stg_die "ACHILLES_VALKEY_PASSWORD missing in $STG_ENV_FILE"
    [ -n "$eg_s3_key_id" ] || stg_die "ACHILLES_EGRESS_S3_ACCESS_KEY_ID missing in $STG_ENV_FILE"
    [ -n "$eg_s3_secret" ] || stg_die "ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY missing in $STG_ENV_FILE"
    [[ "$eg_cpus" =~ ^[0-9]+(\.[0-9]+)?$ ]] || stg_die "invalid ACHILLES_EGRESS_CPUS: $eg_cpus"
    [[ "$eg_threads" =~ ^[0-9]+$ ]] || stg_die "invalid ACHILLES_EGRESS_ENCODER_THREADS: $eg_threads"
    [[ "$eg_max_mem" =~ ^[0-9]+(\.[0-9]+)?$ ]] || stg_die "invalid ACHILLES_EGRESS_MAX_MEMORY: $eg_max_mem"

    (
      umask 077
      # All secrets reach jq through its environment, never its argv (visible in ps).
      LK_KEY="$lk_key" LK_SECRET="$lk_secret" VK_PASS="$vk_pass" \
      EG_S3_KEY_ID="$eg_s3_key_id" EG_S3_SECRET="$eg_s3_secret" \
      EG_S3_ENDPOINT="$eg_s3_endpoint" \
      S3_REGION="$s3_region" S3_BUCKET="$s3_bucket" \
      EG_CPUS="$eg_cpus" EG_THREADS="$eg_threads" EG_MAX_MEM="$eg_max_mem" \
      jq -n '{
        api_key: env.LK_KEY,
        api_secret: env.LK_SECRET,
        ws_url: "ws://livekit:7880",
        insecure: true,
        health_port: 9090,
        disallow_local_storage: true,
        video_encoder_threads: (env.EG_THREADS | tonumber),
        redis: {
          address: "valkey:6379",
          password: env.VK_PASS
        },
        storage: {
          s3: {
            access_key: env.EG_S3_KEY_ID,
            secret: env.EG_S3_SECRET,
            region: env.S3_REGION,
            endpoint: env.EG_S3_ENDPOINT,
            bucket: env.S3_BUCKET,
            force_path_style: true
          }
        },
        session_limits: {
          file_output_max_duration: "4h",
          file_output_max_size: 3758096384
        },
        cpu_cost: {
          room_composite_cpu_cost: (env.EG_CPUS | tonumber),
          web_cpu_cost: (env.EG_CPUS | tonumber),
          audio_room_composite_cpu_cost: 1.0,
          audio_web_cpu_cost: 1.0,
          participant_cpu_cost: 1.0,
          track_composite_cpu_cost: 1.0,
          track_cpu_cost: 0.5,
          memory_source: "cgroup",
          max_memory: (env.EG_MAX_MEM | tonumber),
          memory_cost: 0,
          memory_kill_grace_sec: 15
        }
      }' >"$eg_cfg_file.tmp"
      chmod 600 "$eg_cfg_file.tmp"
      chown "${eg_uid}:0" "$eg_cfg_file.tmp"
      mv -f "$eg_cfg_file.tmp" "$eg_cfg_file"
    )
    stg_xtrace_restore
    stg_log "rendered $eg_cfg_file (600, owner ${eg_uid}:0)"
  fi
else
  for stale in "$STG_ETC/valkey.conf" "$STG_ETC/egress.yaml"; do
    if [ -e "$stale" ] || [ -L "$stale" ]; then
      run_action "remove stale $stale" rm -f "$stale"
    fi
  done
fi

# 5. Pre-create SeaweedFS and Caddy volumes with required non-root ownership
sw_image="$(stg_compose_service_image seaweedfs "$SRC_DIR/compose.yaml")"
sw_image="${sw_image:-$SEAWEEDFS_IMAGE}"
caddy_image="$(stg_compose_caddy_image "$SRC_DIR/compose.yaml")"
caddy_uid="$(env_get ACHILLES_CADDY_UID)"; caddy_uid="${caddy_uid:-10001}"
if [ "$external_s3" -eq 1 ]; then
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] skip ensuring the seaweedfs-data volume (external S3)\n'
  else
    stg_log "external S3 configured; not ensuring the seaweedfs-data volume"
  fi
else
  stg_ensure_owned_volume seaweedfs-data "${sw_uid}:${sw_uid}" "$sw_image" "$dry_run"
fi
stg_ensure_owned_volume caddy-data "${caddy_uid}:${caddy_uid}" "$caddy_image" "$dry_run"
stg_ensure_owned_volume caddy-config "${caddy_uid}:${caddy_uid}" "$caddy_image" "$dry_run"
if [ "$recorder_enabled" = "true" ]; then
  stg_ensure_owned_volume recorder-compose-scratch "${rec_uid}:${rec_uid}" "$caddy_image" "$dry_run"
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
