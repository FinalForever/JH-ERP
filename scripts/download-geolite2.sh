#!/bin/sh
# 下载 MaxMind GeoLite2-City.mmdb（P3TERX/GeoLite.mmdb 每周同步的 Release）到 ./geoip/
# 用法：sh scripts/download-geolite2.sh [目标目录，默认 ./geoip]
# 下载后请按 INSTALL.md 设置权限（UID/GID 1001，目录 750，文件 640），再 docker compose restart app。
set -eu
DEST_DIR="${1:-./geoip}"
URL="${GEOLITE2_URL:-https://github.com/P3TERX/GeoLite.mmdb/releases/latest/download/GeoLite2-City.mmdb}"
mkdir -p "$DEST_DIR"
TMP="$DEST_DIR/.GeoLite2-City.mmdb.download"
echo "下载 $URL"
curl -fL --retry 3 --connect-timeout 20 -o "$TMP" "$URL"
SIZE=$(wc -c < "$TMP" | tr -d ' ')
if [ "$SIZE" -lt 1000000 ]; then
  echo "下载的文件过小（$SIZE 字节），可能不是有效的 GeoLite2-City.mmdb" >&2
  rm -f "$TMP"
  exit 1
fi
mv -f "$TMP" "$DEST_DIR/GeoLite2-City.mmdb"
echo "已保存到 $DEST_DIR/GeoLite2-City.mmdb（$SIZE 字节）"
