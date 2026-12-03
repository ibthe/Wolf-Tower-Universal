#!/bin/bash
set -u
FAILURE=0

fail() {
  FAILURE=1
  printf 'FAILED %s\n' "$1" > "$STATE/state"
  exit 1
}

route_is_ours() {
  route -n get "$1" 2>/dev/null | grep -q "interface: $TUN_IF"
}

delete_route_if_ours() {
  if route_is_ours "$1"; then
    route -n delete "$2" "$1" >/dev/null 2>&1 || true
  fi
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
    if printf '%s\\n' "$dns" | grep -q "There aren't any DNS Servers"; then
      printf 'EMPTY\\n' > "$STATE/dns/value-$count"
    elif [ -z "$dns" ]; then
      printf 'EMPTY\\n' > "$STATE/dns/value-$count"
    else
      printf '%s\\n' "$dns" > "$STATE/dns/value-$count"
    fi
    printf '%s\\n' "$count" >> "$STATE/dns/indexes"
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
}

restore_dns() {
  [ -f "$STATE/dns/indexes" ] || return 0
  failed=0
  while IFS= read -r index; do
    case "$index" in ''|*[!0-9]*) continue ;; esac
    service="$(cat "$STATE/dns/service-$index" 2>/dev/null || true)"
    [ -n "$service" ] || continue
    value="$STATE/dns/value-$index"
    if [ ! -f "$value" ]; then failed=1; continue; fi
    if grep -q '^EMPTY
  trap - EXIT TERM INT HUP
  delete_route_if_ours 0.0.0.0/1 -inet
  delete_route_if_ours 128.0.0.0/1 -inet
  if [ "$HAS_IPV6" = "yes" ]; then
    delete_route_if_ours ::/1 -inet6
    delete_route_if_ours 8000::/1 -inet6
  fi
  restore_dns || echo "[$(date)] WARNING: failed to restore one or more DNS services"
  if [ -n "$HEV_PID" ] && kill -0 "$HEV_PID" 2>/dev/null; then
    hev_cmd="$(ps -p "$HEV_PID" -o command= 2>/dev/null || true)"
    case "$hev_cmd" in *hev-socks5-tunnel*) kill -TERM "$HEV_PID" 2>/dev/null || true; sleep 1; kill -KILL "$HEV_PID" 2>/dev/null || true ;; esac
  fi
  if [ -f "$PIDS" ]; then
    while IFS= read -r pid; do
      case "$pid" in
        ''|*[!0-9]*) continue ;;
      esac
      [ "$pid" -gt 1 ] || continue
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in *ciadpi*|*sing-box*) kill -TERM "$pid" 2>/dev/null || true ;; esac
    done < "$PIDS"
    sleep 1
    while IFS= read -r pid; do
      case "$pid" in
        ''|*[!0-9]*) continue ;;
      esac
      [ "$pid" -gt 1 ] || continue
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in *ciadpi*|*sing-box*) kill -KILL "$pid" 2>/dev/null || true ;; esac
    done < "$PIDS"
  fi
  rm -f "$STATE/supervisor.pid"
  if [ "$FAILURE" -eq 0 ]; then printf 'STOPPED\n' > "$STATE/state"; fi
}

if [ "${1:-}" = "recover" ]; then
  STATE="$2"; PIDS="$3"; TUN_IF="utun1"
  if route -n get 0.0.0.0/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet 0.0.0.0/1 >/dev/null 2>&1 || true; fi
  if route -n get 128.0.0.0/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet 128.0.0.0/1 >/dev/null 2>&1 || true; fi
  if route -n get ::/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet6 ::/1 >/dev/null 2>&1 || true; fi
  if route -n get 8000::/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet6 8000::/1 >/dev/null 2>&1 || true; fi
  restore_dns || true
  if [ -f "$STATE/hev.pid" ]; then
    hp="$(cat "$STATE/hev.pid" 2>/dev/null || true)"
    case "$hp" in *[!0-9]*|'') ;; *) if [ "$hp" -gt 1 ]; then cmd="$(ps -p "$hp" -o command= 2>/dev/null || true)"; case "$cmd" in *hev-socks5-tunnel*) kill -TERM "$hp" 2>/dev/null || true ;; esac; fi ;; esac
  fi
  if [ -f "$PIDS" ]; then
    while IFS= read -r pid; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      if [ "$pid" -gt 1 ]; then cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"; case "$cmd" in *ciadpi*|*sing-box*) kill -TERM "$pid" 2>/dev/null || true ;; esac; fi
    done < "$PIDS"
  fi
  rm -f "$STATE/supervisor.pid"
  printf 'STOPPED\n' > "$STATE/state"
  exit 0
fi

if [ "${1:-}" = "start" ]; then
  shift
  CONFIG="$1"; STATE="$2"; HEV="$3"; PIDS="$4"; LOG="$5"
  mkdir -p "$STATE"
  if [ -f "$STATE/supervisor.pid" ]; then
    old="$(cat "$STATE/supervisor.pid" 2>/dev/null || true)"
    case "$old" in *[!0-9]*|'') ;; *) if kill -0 "$old" 2>/dev/null; then exit 0; fi ;; esac
  fi
  if [ -f "$STATE/dns/indexes" ]; then /bin/bash "$0" recover "$STATE" "$PIDS" || true; fi
  rm -f "$STATE/stop"
  nohup /bin/bash "$0" supervise "$CONFIG" "$STATE" "$HEV" "$PIDS" "$LOG" >/dev/null 2>&1 </dev/null &
  echo $! > "$STATE/supervisor.pid"
  chmod 644 "$STATE/supervisor.pid"
  exit 0
fi

if [ "${1:-}" != "supervise" ]; then
  echo "usage: $0 start CONFIG STATE_DIR HEV_BIN PIDS LOG" >&2
  exit 2
fi

shift
CONFIG="$1"; STATE="$2"; HEV="$3"; PIDS="$4"; LOG="$5"
TUN_IF="utun1"
HEV_PID=""
HAS_IPV6="no"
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

# Preserve the existing physical default routes. More-specific LAN routes remain
# untouched; two /1 routes per family steer Internet traffic into the tunnel.
if route -n get -inet 0.0.0.0/1 >/dev/null 2>&1 || route -n get -inet 128.0.0.0/1 >/dev/null 2>&1; then
  printf 'FAILED conflicting IPv4 /1 route already exists\n' > "$STATE/state"
  exit 1
fi
if route -n get -inet6 ::/1 >/dev/null 2>&1 || route -n get -inet6 8000::/1 >/dev/null 2>&1; then
  printf 'FAILED conflicting IPv6 /1 route already exists\n' > "$STATE/state"
  exit 1
fi
if route -n get -inet6 default >/dev/null 2>&1; then HAS_IPV6="yes"; fi

cleanup_on_exit() {
  cleanup
}
trap cleanup_on_exit EXIT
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

save_dns || fail "could not save current DNS configuration"
route -n add -inet 0.0.0.0/1 -interface "$TUN_IF" || fail "could not add IPv4 lower /1 route"
route -n add -inet 128.0.0.0/1 -interface "$TUN_IF" || fail "could not add IPv4 upper /1 route"
if [ "$HAS_IPV6" = "yes" ]; then
  route -n add -inet6 ::/1 -interface "$TUN_IF" || fail "could not add IPv6 lower /1 route"
  route -n add -inet6 8000::/1 -interface "$TUN_IF" || fail "could not add IPv6 upper /1 route"
fi

apply_dns || fail "could not switch system DNS to Hev mapdns"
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
 "$value"; then
      networksetup -setdnsservers "$service" Empty || failed=1
    else
      dns_values=()
      while IFS= read -r server; do
        [ -n "$server" ] && dns_values+=("$server")
      done < "$value"
      if [ "${#dns_values[@]}" -gt 0 ]; then
        networksetup -setdnsservers "$service" "${dns_values[@]}" || failed=1
      else
        networksetup -setdnsservers "$service" Empty || failed=1
      fi
    fi
  done < "$STATE/dns/indexes"
  if [ "$failed" -eq 0 ]; then rm -rf "$STATE/dns"; fi
  [ "$failed" -eq 0 ]
}

cleanup() {
  trap - EXIT TERM INT HUP
  delete_route_if_ours 0.0.0.0/1 -inet
  delete_route_if_ours 128.0.0.0/1 -inet
  if [ "$HAS_IPV6" = "yes" ]; then
    delete_route_if_ours ::/1 -inet6
    delete_route_if_ours 8000::/1 -inet6
  fi
  if [ -n "$HEV_PID" ] && kill -0 "$HEV_PID" 2>/dev/null; then
    hev_cmd="$(ps -p "$HEV_PID" -o command= 2>/dev/null || true)"
    case "$hev_cmd" in *hev-socks5-tunnel*) kill -TERM "$HEV_PID" 2>/dev/null || true; sleep 1; kill -KILL "$HEV_PID" 2>/dev/null || true ;; esac
  fi
  if [ -f "$PIDS" ]; then
    while IFS= read -r pid; do
      case "$pid" in
        ''|*[!0-9]*) continue ;;
      esac
      [ "$pid" -gt 1 ] || continue
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in *ciadpi*|*sing-box*) kill -TERM "$pid" 2>/dev/null || true ;; esac
    done < "$PIDS"
    sleep 1
    while IFS= read -r pid; do
      case "$pid" in
        ''|*[!0-9]*) continue ;;
      esac
      [ "$pid" -gt 1 ] || continue
      cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
      case "$cmd" in *ciadpi*|*sing-box*) kill -KILL "$pid" 2>/dev/null || true ;; esac
    done < "$PIDS"
  fi
  rm -f "$STATE/supervisor.pid"
  if [ "$FAILURE" -eq 0 ]; then printf 'STOPPED\n' > "$STATE/state"; fi
}

if [ "${1:-}" = "recover" ]; then
  STATE="$2"; PIDS="$3"; TUN_IF="utun1"
  if route -n get 0.0.0.0/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet 0.0.0.0/1 >/dev/null 2>&1 || true; fi
  if route -n get 128.0.0.0/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet 128.0.0.0/1 >/dev/null 2>&1 || true; fi
  if route -n get ::/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet6 ::/1 >/dev/null 2>&1 || true; fi
  if route -n get 8000::/1 2>/dev/null | grep -q "interface: $TUN_IF"; then route -n delete -inet6 8000::/1 >/dev/null 2>&1 || true; fi
  if [ -f "$STATE/hev.pid" ]; then
    hp="$(cat "$STATE/hev.pid" 2>/dev/null || true)"
    case "$hp" in *[!0-9]*|'') ;; *) if [ "$hp" -gt 1 ]; then cmd="$(ps -p "$hp" -o command= 2>/dev/null || true)"; case "$cmd" in *hev-socks5-tunnel*) kill -TERM "$hp" 2>/dev/null || true ;; esac; fi ;; esac
  fi
  if [ -f "$PIDS" ]; then
    while IFS= read -r pid; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      if [ "$pid" -gt 1 ]; then cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"; case "$cmd" in *ciadpi*|*sing-box*) kill -TERM "$pid" 2>/dev/null || true ;; esac; fi
    done < "$PIDS"
  fi
  rm -f "$STATE/supervisor.pid"
  printf 'STOPPED\n' > "$STATE/state"
  exit 0
fi

if [ "${1:-}" = "start" ]; then
  shift
  CONFIG="$1"; STATE="$2"; HEV="$3"; PIDS="$4"; LOG="$5"
  mkdir -p "$STATE"
  if [ -f "$STATE/supervisor.pid" ]; then
    old="$(cat "$STATE/supervisor.pid" 2>/dev/null || true)"
    case "$old" in *[!0-9]*|'') ;; *) if kill -0 "$old" 2>/dev/null; then exit 0; fi ;; esac
  fi
  rm -f "$STATE/stop"
  nohup /bin/bash "$0" supervise "$CONFIG" "$STATE" "$HEV" "$PIDS" "$LOG" >/dev/null 2>&1 </dev/null &
  echo $! > "$STATE/supervisor.pid"
  chmod 644 "$STATE/supervisor.pid"
  exit 0
fi

if [ "${1:-}" != "supervise" ]; then
  echo "usage: $0 start CONFIG STATE_DIR HEV_BIN PIDS LOG" >&2
  exit 2
fi

shift
CONFIG="$1"; STATE="$2"; HEV="$3"; PIDS="$4"; LOG="$5"
TUN_IF="utun1"
HEV_PID=""
HAS_IPV6="no"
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

# Preserve the existing physical default routes. More-specific LAN routes remain
# untouched; two /1 routes per family steer Internet traffic into the tunnel.
if route -n get -inet 0.0.0.0/1 >/dev/null 2>&1 || route -n get -inet 128.0.0.0/1 >/dev/null 2>&1; then
  printf 'FAILED conflicting IPv4 /1 route already exists\n' > "$STATE/state"
  exit 1
fi
if route -n get -inet6 ::/1 >/dev/null 2>&1 || route -n get -inet6 8000::/1 >/dev/null 2>&1; then
  printf 'FAILED conflicting IPv6 /1 route already exists\n' > "$STATE/state"
  exit 1
fi
if route -n get -inet6 default >/dev/null 2>&1; then HAS_IPV6="yes"; fi

cleanup_on_exit() {
  cleanup
}
trap cleanup_on_exit EXIT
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

route -n add -inet 0.0.0.0/1 -interface "$TUN_IF" || fail "could not add IPv4 lower /1 route"
route -n add -inet 128.0.0.0/1 -interface "$TUN_IF" || fail "could not add IPv4 upper /1 route"
if [ "$HAS_IPV6" = "yes" ]; then
  route -n add -inet6 ::/1 -interface "$TUN_IF" || fail "could not add IPv6 lower /1 route"
  route -n add -inet6 8000::/1 -interface "$TUN_IF" || fail "could not add IPv6 upper /1 route"
fi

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
