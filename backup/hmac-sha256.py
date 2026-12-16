#!/usr/bin/env python3
"""HMAC-SHA256 helper for backup/restore scripts.

Secrets are read from environment variables (never argv), so they do not appear in
/proc/<pid>/cmdline or shell audit logs. Usage:
  printf '%s' DATA | python3 hmac-sha256.py alert
  python3 hmac-sha256.py backup-mac /path/to/file
"""
import hashlib
import hmac
import os
import sys


def fail(message):
    sys.stderr.write(message + "\n")
    sys.exit(1)


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode == "alert":
        secret = os.environ.get("BACKUP_ALERT_SECRET", "")
        if len(secret.encode("utf-8")) < 32:
            fail("BACKUP_ALERT_SECRET missing or too short")
        data = sys.stdin.buffer.read()
        digest = hmac.new(secret.encode("utf-8"), data, hashlib.sha256).hexdigest()
        sys.stdout.write(digest + "\n")
        return
    if mode == "backup-mac":
        if len(sys.argv) != 3:
            fail("backup-mac requires a file path")
        encryption_key = os.environ.get("BACKUP_ENCRYPTION_KEY", "")
        if not encryption_key:
            fail("BACKUP_ENCRYPTION_KEY not set")
        key = hashlib.sha256(("jh-erp-backup-mac-v1:" + encryption_key).encode("utf-8")).digest()
        mac = hmac.new(key, digestmod=hashlib.sha256)
        try:
            with open(sys.argv[2], "rb") as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    mac.update(chunk)
        except OSError as exc:
            fail("cannot read backup file: %s" % exc)
        sys.stdout.write(mac.hexdigest() + "\n")
        return
    fail("unknown mode")


if __name__ == "__main__":
    main()
