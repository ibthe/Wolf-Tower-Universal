#!/usr/bin/env bash
# Retry Gradle only when dependency resolution failed because a remote repository throttled or errored.
set -u
log_file="$(mktemp)"
trap 'rm -f "$log_file"' EXIT
max_attempts=4
for attempt in $(seq 1 "$max_attempts"); do
  : > "$log_file"
  set +e
  gradle "$@" 2>&1 | tee "$log_file"
  status=${PIPESTATUS[0]}
  set -e
  if [ "$status" -eq 0 ]; then
    exit 0
  fi
  if ! grep -Eqi 'HTTP 429|status code: 429|Too Many Requests|HTTP 5[0-9][0-9]|status code: 5[0-9][0-9]' "$log_file"; then
    exit "$status"
  fi
  if [ "$attempt" -ge "$max_attempts" ]; then
    echo "::error::Gradle dependency repositories remained rate-limited after $max_attempts attempts"
    exit "$status"
  fi
  delay=$((attempt * 15))
  echo "::warning::Gradle dependency repository returned a transient 429/5xx; retry $((attempt + 1))/$max_attempts in ${delay}s"
  sleep "$delay"
done
exit 1
