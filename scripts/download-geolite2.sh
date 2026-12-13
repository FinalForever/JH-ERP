#!/bin/sh
# 下载 MaxMind GeoLite2-City.mmdb（P3TERX/GeoLite.mmdb 的 GitHub Release）。
# 默认通过 GitHub Release API 读取资产 SHA-256；校验大小、哈希、MMDB 类型与可读性后才替换旧库。
# 用法：sh scripts/download-geolite2.sh [目标目录，默认 ./geoip]
# 自定义 GEOLITE2_URL 时必须同时设置 GEOLITE2_SHA256（64 位十六进制）。
# 下载后请按 INSTALL.md 设置权限（UID/GID 1001，目录 750，文件 640），再 docker compose restart app。
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PROJECT_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
DEST_DIR="${1:-./geoip}"
mkdir -p "$DEST_DIR"
DEST_DIR=$(CDPATH= cd -- "$DEST_DIR" && pwd)
TMP="$DEST_DIR/.GeoLite2-City.mmdb.download"
META="$DEST_DIR/.GeoLite2-City.release.json"
cleanup() { rm -f "$TMP" "$META"; }
trap cleanup 0 HUP INT TERM
rm -f "$TMP" "$META"

URL="${GEOLITE2_URL:-}"
EXPECTED_SHA256=""
EXPECTED_SIZE=""
if [ -n "$URL" ]; then
  EXPECTED_SHA256="${GEOLITE2_SHA256:-}"
  case "$EXPECTED_SHA256" in
    ''|*[!0123456789abcdefABCDEF]*)
      echo "自定义 GEOLITE2_URL 必须同时设置 64 位 GEOLITE2_SHA256；旧数据库保持不变。" >&2
      exit 1
      ;;
  esac
  if [ "${#EXPECTED_SHA256}" -ne 64 ]; then
    echo "GEOLITE2_SHA256 必须是 64 位十六进制；旧数据库保持不变。" >&2
    exit 1
  fi
  EXPECTED_SHA256=$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f')
else
  API_URL="https://api.github.com/repos/P3TERX/GeoLite.mmdb/releases/latest"
  echo "读取 GitHub Release 的 GeoLite2-City SHA-256 元数据"
  curl -fL --retry 3 --connect-timeout 20 \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2026-03-10' \
    -H 'User-Agent: JH-ERP-GeoLite2-Updater' \
    -o "$META" "$API_URL"

  if [ -f "$PROJECT_DIR/node_modules/mmdb-lib/package.json" ] && command -v node >/dev/null 2>&1; then
    RELEASE_INFO=$(node "$SCRIPT_DIR/geolite2-release-asset.mjs" "$META")
  elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && [ -f "$PROJECT_DIR/docker-compose.yaml" ]; then
    RELEASE_INFO=$(cd "$PROJECT_DIR" && docker compose run --rm --no-deps --network none \
      --entrypoint node \
      --volume "$SCRIPT_DIR/geolite2-release-asset.mjs:/app/scripts/geolite2-release-asset.mjs:ro" \
      --volume "$META:/tmp/geolite2-release.json:ro" \
      app /app/scripts/geolite2-release-asset.mjs /tmp/geolite2-release.json)
  else
    echo "无法解析 GitHub Release 元数据：请在项目目录执行 npm ci，或确保已有 Docker Compose app 镜像；旧数据库保持不变。" >&2
    exit 1
  fi
  URL=$(printf '%s\n' "$RELEASE_INFO" | sed -n '1p')
  EXPECTED_SHA256=$(printf '%s\n' "$RELEASE_INFO" | sed -n '2p')
  EXPECTED_SIZE=$(printf '%s\n' "$RELEASE_INFO" | sed -n '3p')
  case "$URL" in
    https://github.com/P3TERX/GeoLite.mmdb/releases/download/*) ;;
    *) echo "GitHub Release 下载地址无效；旧数据库保持不变。" >&2; exit 1 ;;
  esac
fi

if [ -z "$URL" ] || [ "${#EXPECTED_SHA256}" -ne 64 ]; then
  echo "缺少有效的下载地址或 SHA-256 摘要；旧数据库保持不变。" >&2
  exit 1
fi

echo "下载 GeoLite2-City.mmdb"
curl -fL --retry 3 --connect-timeout 20 --max-time 300 -o "$TMP" "$URL"
SIZE=$(wc -c < "$TMP" | tr -d ' ')
if [ "$SIZE" -lt 1000000 ] || [ "$SIZE" -gt 200000000 ]; then
  echo "下载文件大小不在 1–200 MB 范围内（$SIZE 字节）；旧数据库保持不变。" >&2
  exit 1
fi
if [ -n "$EXPECTED_SIZE" ] && [ "$SIZE" -ne "$EXPECTED_SIZE" ]; then
  echo "下载大小与 GitHub Release 元数据不一致（$SIZE / $EXPECTED_SIZE 字节）；旧数据库保持不变。" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA256=$(sha256sum "$TMP" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA256=$(shasum -a 256 "$TMP" | awk '{print $1}')
elif command -v openssl >/dev/null 2>&1; then
  ACTUAL_SHA256=$(openssl dgst -sha256 "$TMP" | sed 's/^.*= //')
else
  echo "缺少 sha256sum、shasum 或 openssl，无法校验下载摘要；旧数据库保持不变。" >&2
  exit 1
fi
ACTUAL_SHA256=$(printf '%s' "$ACTUAL_SHA256" | tr 'A-F' 'a-f')
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "GeoLite2-City SHA-256 不匹配；旧数据库保持不变。" >&2
  exit 1
fi
echo "SHA-256 校验通过（$SIZE 字节）"

if [ -f "$PROJECT_DIR/node_modules/mmdb-lib/package.json" ] && command -v node >/dev/null 2>&1; then
  node "$SCRIPT_DIR/validate-geolite2.mjs" "$TMP"
elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && [ -f "$PROJECT_DIR/docker-compose.yaml" ]; then
  (cd "$PROJECT_DIR" && docker compose run --rm --no-deps --network none \
    --entrypoint node \
    --volume "$SCRIPT_DIR/validate-geolite2.mjs:/app/scripts/validate-geolite2.mjs:ro" \
    --volume "$DEST_DIR:/tmp/geolite2:ro" \
    app /app/scripts/validate-geolite2.mjs "/tmp/geolite2/$(basename "$TMP")")
else
  echo "无法验证 MMDB：请在项目目录执行 npm ci，或确保已有 Docker Compose app 镜像；旧数据库保持不变。" >&2
  exit 1
fi

mv -f "$TMP" "$DEST_DIR/GeoLite2-City.mmdb"
echo "已保存到 $DEST_DIR/GeoLite2-City.mmdb（$SIZE 字节）"
