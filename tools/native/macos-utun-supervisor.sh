#!/bin/bash
set -u
FAILURE=0

route_is_ours() {
  route -n get "$1" 2>/dev/null | grep -q "interface: $TUN_IF"
}

delete_route_if_ours() {
  if route_is_ours "$1"; then
    route -n delete "$2" "$1" >/dev/null 2>&1 || true
  fi
}

add_doh_routes() {
  : > "$STATE/doh-routes"
  for ip in 1.1.1.1 1.0.0.1 8.8.8.8 8.8.4.4; do
    existing="$(route -n get "$ip" 2>/dev/null || true)"
    if printf '%s\n' "$existing" | grep -q "destination: $ip"; then
      if printf '%s\n' "$existing" | grep -q "interface: $PHYS_IF"; then
        continue
      fi
      return 1
    fi
    route -n add -host "$ip" "$PHYS_GW" -ifscope "$PHYS_IF" || return 1
    printf '%s\n' "$ip" >> "$STATE/doh-routes"
  done
}

delete_doh_routes() {
  [ -f "$STATE/doh-routes" ] || return 0
  while IFS= read -r ip; do
    case "$ip" in 1.1.1.1|1.0.0.1|8.8.8.8|8.8.4.4) ;; *) continue ;; esac
    out="$(route -n get "$ip" 2>/dev/null || true)"
    if printf '%s\n' "$out" | grep -q "gateway: $PHYS_GW" && printf '%s\n' "$out" | grep -q "interface: $PHYS_IF"; then
      route -n delete -host "$ip" >/dev/null 2>&1 || true
    fi
  done < "$STATE/doh-routes"
  rm -f "$STATE/doh-routes"
}

save_dns() {
  mkdir -p "$STATE/dns"
  : > "$STATE/dns/indexes"
  count=0
  while IFS= read -r service; do
    [ -n "$service" ] || continue
    case "$service" in \**) continue ;; esac
    count=$((count + 1))
    printf '%s' "$service" > "$STATE/dns/service-$count"
    dns="$(networksetup -getdnsservers "$service" 2>/dev/null)" || return 1
    if printf '%s\n' "$dns" | grep -q "There aren't any DNS Servers"; then
      printf 'EMPTY\n' > "$STATE/dns/value-$count"
    elif [ -z "$dns" ]; then
      printf 'EMPTY\n' > "$STATE/dns/value-$count"
    else
      printf '%s\n' "$dns" > "$STATE/dns/value-$count"
    fi
    printf '%s\n' "$count" >> "$STATE/dns/indexes"
  done < <(networksetup -listallnetworkservices 2>/dev/null | tail -n +2)
  [ "$count" -gt 0 ]
}

apply_dns() {
  [ -f "$STATE/dns/indexes" ] || return 1
  while IFS= read -r index; do
    case "$index" in ''|*[!0-9]*) continue ;; esac
    service="$(cat "$STATE/dns/service-$index")"
    networksetup -setdnsservers "$service" 198.18.0.2 || return 1
  done < "$STATE/dns/indexes"
  dscacheutil -flushcache >/dev/null 2>&1 || true
  killall -HUP mDNSResponder >/dev/null 2>&1 || true
}

restore_dns() {
  [ -f "$STATE/dns/indexes" ] || return 0
  failed=0
  while IFS= read -r index; do
    case "$index" in ''|*[!0-9]*) continue ;; esac
    service="$(cat "$STATE/dns/service-$index" 2>/dev/null || true)"
    [ -n "$service" ] || continue
    current="$(networksetup -getdnsservers "$service" 2>/dev/null || true)"
    if ! printf '%s\n' "$current" | grep -Fxq '198.18.0.2'; then
      echo "[$(date)] DNS on $service was changed externally; leaving it untouched"
      continue
    fi
    value="$STATE/dns/value-$index"
    if [ ! -f "$value" ]; then failed=1; continue; fi
    if grep -q '^EMPTY$' "$value"; then
      networksetup -setdnsservers "$service" Empty || failed=1
    else
      set --
      while IFS= read -r server; do
        [ -n "$server" ] && set -- "$@" "$server"
      done < "$value"
      if [ "$#" -gt 0 ]; then
        networksetup -setdnsservers "$service" "$@" || failed=1
      else
        networksetup -setdnsservers "$service" Empty || failed=1
      fi
    fi
  done < "$STATE/dns/indexes"
  dscacheutil -flushcache >/dev/null 2>&1 || true
  killall -HUP mDNSResponder >/dev/null 2>&1 || true
  if [ "$failed" -eq 0 ]; then rm -rf "$STATE/dns"; fi
  [ "$failed" -eq 0 ]
}

cleanup() {
  trap - EXIT TERM INT HUP
  delete_route_if_ours 0.0.0.0/1 -inet
  delete_route_if_ours 128.0.0.0/1 -inet
  delete_route_if_ours ::/1 -inet6
  delete_route_if_ours 8000::/1 -inet6
  delete_doh_routes
  DNS_RESTORE_FAILED=0
  restore_dns || { DNS_RESTORE_FAILED=1; echo "[$(date)] WARNING: failed to restore one or more DNS services"; }
  if [ -n "$HEV_PID" ] && kill -0 "$HEV_PID" 2>/dev/null; then
    cmd="$(ps -p "$HEV_PID" -o command= 2>/dev/null || true)"
    case "$cmd" in *hev-socks5-tunnel*) kill -TERM "$HEV_PID" 2>/dev/null || true; sleep 1; kill -KILL "$HEV_PID" 2>/dev/null || true ;; esac
  fi
  if [ -f "$PIDS" ]; then
    while IFS= read -r pid; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      [ "$pid" -gt 1 ] || continue
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in *ciadpi*|*sing-box*) kill -TERM "$pid" 2>/dev/null || true ;; esac
    done < "$PIDS"
    sleep 1
    while IFS= read -r pid; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      [ "$pid" -gt 1 ] || continue
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in *ciadpi*|*sing-box*) kill -KILL "$pid" 2>/dev/null || true ;; esac
    done < "$PIDS"
  fi
  rm -f "$STATE/supervisor.pid"
  if [ "$FAILURE" -eq 0 ]; then
    if [ "$DNS_RESTORE_FAILED" -eq 0 ]; then printf 'STOPPED\n' > "$STATE/state"; else printf 'STOPPED_DNS_RESTORE_FAILED\n' > "$STATE/state"; fi
  fi
}

recover() {
  STATE="$1"
  PIDS="$2"
  TUN_IF="utun1"
  hp=""
  PHYS_IF="$(cat "$STATE/physical-if" 2>/dev/null || true)"
  PHYS_GW="$(cat "$STATE/physical-gateway" 2>/dev/null || true)"
  if [ -f "$STATE/supervisor.pid" ]; then
    spid="$(cat "$STATE/supervisor.pid" 2>/dev/null || true)"
    case "$spid" in
      ''|*[!0-9]*) ;;
      *)
        if [ "$spid" -gt 1 ]; then
          cmd="$(ps -p "$spid" -o command= 2>/dev/null || true)"
          case "$cmd" in
            *macos-utun-supervisor.sh*supervise*)
              kill -TERM "$spid" 2>/dev/null || true
              sleep 2
              cmd="$(ps -p "$spid" -o command= 2>/dev/null || true)"
              case "$cmd" in *macos-utun-supervisor.sh*supervise*) kill -KILL "$spid" 2>/dev/null || true ;; esac
              ;;
          esac
        fi
        ;;
    esac
  fi
  delete_route_if_ours 0.0.0.0/1 -inet
  delete_route_if_ours 128.0.0.0/1 -inet
  delete_route_if_ours ::/1 -inet6
  delete_route_if_ours 8000::/1 -inet6
  delete_doh_routes
  dns_restore_ok=0
  restore_dns || dns_restore_ok=1
  if [ -f "$STATE/hev.pid" ]; then
    hp="$(cat "$STATE/hev.pid" 2>/dev/null || true)"
    case "$hp" in
      ''|*[!0-9]*) ;;
      *)
        if [ "$hp" -gt 1 ]; then
          cmd="$(ps -p "$hp" -o command= 2>/dev/null || true)"
          case "$cmd" in *hev-socks5-tunnel*) kill -TERM "$hp" 2>/dev/null || true ;; esac
        fi
        ;;
    esac
  fi
  if [ -f "$PIDS" ]; then
    while IFS= read -r pid; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      if [ "$pid" -gt 1 ]; then
        cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
        case "$cmd" in *ciadpi*|*sing-box*) kill -TERM "$pid" 2>/dev/null || true ;; esac
      fi
    done < "$PIDS"
  fi
  sleep 1
  if [ -n "$hp" ]; then
    cmd="$(ps -p "$hp" -o command= 2>/dev/null || true)"
    case "$cmd" in *hev-socks5-tunnel*) kill -KILL "$hp" 2>/dev/null || true ;; esac
  fi
  if [ -f "$PIDS" ]; then
    while IFS= read -r pid; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      [ "$pid" -gt 1 ] || continue
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in *ciadpi*|*sing-box*) kill -KILL "$pid" 2>/dev/null || true ;; esac
    done < "$PIDS"
  fi
  rm -f "$STATE/supervisor.pid"
  if [ "$dns_restore_ok" -eq 0 ]; then
    printf 'STOPPED\n' > "$STATE/state"
  else
    printf 'FAILED DNS restore; backup retained\n' > "$STATE/state"
    return 1
  fi
}

ACTION="$1"
if [ "$ACTION" = "recover" ]; then
  recover "$2" "$3"
  exit 0
fi

if [ "$ACTION" = "start" ]; then
  CONFIG="$2"; STATE="$3"; HEV="$4"; PIDS="$5"; LOG="$6"; PHYS_IF="$7"; PHYS_GW="$8"
  mkdir -p "$STATE"
  if [ -f "$STATE/supervisor.pid" ]; then
    old="$(cat "$STATE/supervisor.pid" 2>/dev/null || true)"
    case "$old" in
      ''|*[!0-9]*) ;;
      *)
        if kill -0 "$old" 2>/dev/null; then
          old_cmd="$(ps -p "$old" -o command= 2>/dev/null || true)"
          case "$old_cmd" in *macos-utun-supervisor.sh*supervise*) exit 0 ;; esac
        fi
        rm -f "$STATE/supervisor.pid"
        ;;
    esac
  fi
  if [ -f "$STATE/dns/indexes" ]; then recover "$STATE" /dev/null || exit 1; fi
  rm -f "$STATE/stop"
  nohup /bin/bash "$0" supervise "$CONFIG" "$STATE" "$HEV" "$PIDS" "$LOG" "$PHYS_IF" "$PHYS_GW" >/dev/null 2>&1 </dev/null &
  echo $! > "$STATE/supervisor.pid"
  chmod 644 "$STATE/supervisor.pid"
  exit 0
fi

if [ "$ACTION" != "supervise" ]; then
  echo "usage: $0 start CONFIG STATE_DIR HEV_BIN PIDS LOG" >&2
  exit 2
fi

CONFIG="$2"; STATE="$3"; HEV="$4"; PIDS="$5"; LOG="$6"; PHYS_IF="$7"; PHYS_GW="$8"
TUN_IF="utun1"
HEV_PID=""
mkdir -p "$STATE"
printf 'STARTING\n' > "$STATE/state"
exec >> "$LOG" 2>&1
echo "[$(date)] supervisor starting; interface=$TUN_IF"

if [ ! -x "$HEV" ] || [ ! -r "$CONFIG" ]; then
  printf 'FAILED missing binary or config\n' > "$STATE/state"
  exit 1
fi
if ifconfig "$TUN_IF" >/dev/null 2>&1; then
  printf 'FAILED utun1 is already occupied; refusing to alter routes\n' > "$STATE/state"
  exit 1
fi
if route -n get -inet 0.0.0.0/1 >/dev/null 2>&1 || route -n get -inet 128.0.0.0/1 >/dev/null 2>&1; then
  printf 'FAILED conflicting IPv4 /1 route already exists\n' > "$STATE/state"
  exit 1
fi
if route -n get -inet6 ::/1 >/dev/null 2>&1 || route -n get -inet6 8000::/1 >/dev/null 2>&1; then
  printf 'FAILED conflicting IPv6 /1 route already exists\n' > "$STATE/state"
  exit 1
fi
HAS_IPV6="no"
if route -n get -inet6 default >/dev/null 2>&1; then HAS_IPV6="yes"; fi

trap cleanup EXIT
trap 'exit 0' TERM INT HUP

"$HEV" "$CONFIG" &
HEV_PID=$!
echo "$HEV_PID" > "$STATE/hev.pid"
ready=0
i=0
while [ "$i" -lt 100 ]; do
  if ! kill -0 "$HEV_PID" 2>/dev/null; then
    FAILURE=1
    printf 'FAILED Hev process exited before utun became ready\n' > "$STATE/state"
    exit 1
  fi
  if ifconfig "$TUN_IF" >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.1
  i=$((i + 1))
done
if [ "$ready" -ne 1 ]; then
  FAILURE=1
  printf 'FAILED utun1 did not appear\n' > "$STATE/state"
  exit 1
fi

save_dns || { FAILURE=1; printf 'FAILED could not save current DNS configuration\n' > "$STATE/state"; exit 1; }
add_doh_routes || { FAILURE=1; printf 'FAILED could not add physical DoH bypass routes\n' > "$STATE/state"; exit 1; }
route -n add -inet 0.0.0.0/1 -interface "$TUN_IF" || { FAILURE=1; printf 'FAILED could not add IPv4 lower /1 route\n' > "$STATE/state"; exit 1; }
route -n add -inet 128.0.0.0/1 -interface "$TUN_IF" || { FAILURE=1; printf 'FAILED could not add IPv4 upper /1 route\n' > "$STATE/state"; exit 1; }
if [ "$HAS_IPV6" = "yes" ]; then
  route -n add -inet6 ::/1 -interface "$TUN_IF" || { FAILURE=1; printf 'FAILED could not add IPv6 lower /1 route\n' > "$STATE/state"; exit 1; }
  route -n add -inet6 8000::/1 -interface "$TUN_IF" || { FAILURE=1; printf 'FAILED could not add IPv6 upper /1 route\n' > "$STATE/state"; exit 1; }
fi
apply_dns || { FAILURE=1; printf 'FAILED could not switch system DNS to Hev mapdns\n' > "$STATE/state"; exit 1; }

printf 'READY\n' > "$STATE/state"
echo "[$(date)] tunnel ready; IPv6=$HAS_IPV6"
while :; do
  [ -f "$STATE/stop" ] && break
  if ! kill -0 "$HEV_PID" 2>/dev/null; then
    echo "[$(date)] Hev exited unexpectedly"
    break
  fi
  if [ ! -f "$STATE/heartbeat" ]; then
    echo "[$(date)] heartbeat missing; restoring routes"
    break
  fi
  now="$(date +%s)"
  beat="$(stat -f %m "$STATE/heartbeat" 2>/dev/null || echo 0)"
  if [ "$beat" -eq 0 ] || [ $((now - beat)) -gt 10 ]; then
    echo "[$(date)] heartbeat expired; restoring routes"
    break
  fi
  sleep 2
done
exit 0
