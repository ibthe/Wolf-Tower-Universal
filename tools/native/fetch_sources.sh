#!/usr/bin/env bash
# Скачивает исходники zapret и sing-box строго по закреплённым тегам (versions.env) в .native-src/.
# Идемпотентен. Пишет NATIVE_VERSIONS.txt с тегами и коммитами для лицензионного уведомления.
set -euo pipefail
NATIVE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$NATIVE_DIR/../.." && pwd)"
# shellcheck disable=SC1091
source "$NATIVE_DIR/versions.env"
NATIVE_SRC="${NATIVE_SRC:-$ROOT/.native-src}"
mkdir -p "$NATIVE_SRC"

fetch() { # имя репозиторий тег
  local name="$1" repo="$2" tag="$3" dir="$NATIVE_SRC/$1"
  if [ ! -d "$dir/.git" ]; then
    if ! git ls-remote --exit-code --tags "$repo" "refs/tags/$tag" > /dev/null; then
      echo "::error::В $repo нет тега $tag. Выберите существующий и поправьте tools/native/versions.env" >&2
      exit 1
    fi
    git clone --quiet --depth 1 --branch "$tag" "$repo" "$dir"
  fi
  echo "$name $tag $(git -C "$dir" rev-parse HEAD) $repo"
}

{
  fetch zapret   https://github.com/bol-van/zapret.git    "$ZAPRET_VERSION"
  fetch sing-box https://github.com/SagerNet/sing-box.git "$SINGBOX_VERSION"
} | tee "$NATIVE_SRC/NATIVE_VERSIONS.txt"
