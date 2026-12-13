#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
JH-ERP 发布打包脚本（v1.51.9 起）

用法：
    python3 scripts/package-release.py [--root 项目目录] [--out 输出zip路径]

说明：
- 把项目目录打包为 JH-ERP-v<version>.zip（版本号读 package.json），条目平铺、无顶层目录，与历史发布包一致。
- 文件名一律以 UTF-8 写入 zip（zipfile 对非 ASCII 名自动置 UTF-8 标志位），
  避免旧打包链把中文名按 CP437 误读后再写回造成的双重编码乱码。
- 打包时会自动修复历史遗留的双重编码文件名（按 CP437 编回字节再按 UTF-8 解码能得到中文名的条目），并打印修复映射。
- Unix 权限固定写入 ZIP：普通文件 0644、源文件带执行位的脚本 0755、目录 0755。
- 排除运行时/本地文件（与 .dockerignore / .gitignore 意图一致）：
  node_modules、.next、.git、out、dist、build、coverage（任意层级）；
  根目录的 data、uploads、backups、restore-uploads、tenant-backups、geoip；
  .env 与 .env.*（保留 .env.example）、任意 rclone.conf、*.log、*.tsbuildinfo、.DS_Store、输出 zip 自身。
  注意：只排除根目录的 uploads，不影响 src/app/api/uploads 接口源码。
- 打包后自检：重读 zip 条目名，断言不再含双重编码乱码，并核对关键中文文件名存在。
"""
import argparse
import json
import os
import re
import shutil
import stat
import sys
import zipfile

EXCLUDED_PARTS = {"node_modules", ".next", ".git", "out", "dist", "build", "coverage", "__pycache__"}
EXCLUDED_ROOT_DIRS = {"data", "uploads", "backups", "restore-uploads", "tenant-backups", "geoip"}
KEY_CHINESE_FILES = ["启动嘉恒进销存-Windows客户端.bat", "desktop/打包Windows安装包.bat"]


def repair_name(name: str) -> str:
    """把双重编码（CP437 误读）的单段文件名修复为正确中文名；无法修复时原样返回。"""
    try:
        fixed = name.encode("cp437").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return name
    if fixed != name and any("\u4e00" <= ch <= "\u9fff" for ch in fixed):
        return fixed
    return name


def repair_arcname(arcname: str) -> str:
    return "/".join(repair_name(part) for part in arcname.split("/"))


def is_excluded(rel: str, out_abs: str, full: str) -> bool:
    parts = rel.split("/")
    if any(part in EXCLUDED_PARTS for part in parts):
        return True
    if len(parts) > 1 and parts[0] in EXCLUDED_ROOT_DIRS:
        return True
    # v2.1.4：不把 v2.0.0 之前的历史验收/测试报告打进新源码包。
    old_test_report = re.match(r"^测试报告-v(\d+)\.(\d+)\.(\d+)(?:[^/]*)$", parts[-1])
    if old_test_report and tuple(map(int, old_test_report.groups())) < (2, 0, 0):
        return True
    # v2.0：Prisma 7 生成的客户端在构建时生成，不进发布包
    if rel == "src/generated" or rel.startswith("src/generated/"):
        return True
    base = parts[-1]
    if base == ".env" or (base.startswith(".env.") and base != ".env.example"):
        return True
    if base == "rclone.conf" or base == ".DS_Store" or base.endswith(".log") or base.endswith(".tsbuildinfo"):
        return True
    if len(parts) == 1 and base.endswith(".exit"):
        return True
    if os.path.abspath(full) == out_abs:
        return True
    return False


def add_directory(zf: zipfile.ZipFile, full: str, arc: str) -> None:
    info = zipfile.ZipInfo.from_file(full, arc)
    info.create_system = 3
    info.compress_type = zipfile.ZIP_STORED
    info.external_attr = ((stat.S_IFDIR | 0o755) << 16) | 0x10
    zf.writestr(info, b"")


def add_file(zf: zipfile.ZipFile, full: str, arc: str) -> None:
    info = zipfile.ZipInfo.from_file(full, arc)
    info.create_system = 3
    info.compress_type = zipfile.ZIP_DEFLATED
    source_mode = os.stat(full, follow_symlinks=False).st_mode
    permissions = 0o755 if source_mode & 0o111 else 0o644
    info.external_attr = (stat.S_IFREG | permissions) << 16
    with open(full, "rb") as src, zf.open(info, "w") as dst:
        shutil.copyfileobj(src, dst)


def main() -> int:
    parser = argparse.ArgumentParser(description="JH-ERP 发布打包（UTF-8 文件名 + 权限映射 + 打包后自检）")
    parser.add_argument("--root", default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        help="项目根目录（默认：本脚本所在 scripts/ 的上一级）")
    parser.add_argument("--out", default=None, help="输出 zip 路径（默认：当前目录下 JH-ERP-v<version>.zip）")
    args = parser.parse_args()

    root = os.path.abspath(args.root)
    with open(os.path.join(root, "package.json"), encoding="utf-8") as f:
        version = json.load(f)["version"]
    out = os.path.abspath(args.out) if args.out else os.path.abspath(f"JH-ERP-v{version}.zip")

    entries = []  # (full_path, arcname, is_directory)
    repairs = []
    for dirpath, dirnames, filenames in os.walk(root):
        kept_dirs = []
        for dirname in sorted(dirnames):
            full = os.path.join(dirpath, dirname)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if dirpath == root and dirname in EXCLUDED_ROOT_DIRS:
                continue
            if is_excluded(rel, out, full) or os.path.islink(full):
                continue
            arc = repair_arcname(rel).rstrip("/") + "/"
            if arc != rel + "/":
                repairs.append((rel, arc))
            entries.append((full, arc, True))
            kept_dirs.append(dirname)
        dirnames[:] = kept_dirs
        for filename in sorted(filenames):
            full = os.path.join(dirpath, filename)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if is_excluded(rel, out, full):
                continue
            arc = repair_arcname(rel)
            if arc != rel:
                repairs.append((rel, arc))
            entries.append((full, arc, False))

    if os.path.exists(out):
        os.remove(out)
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for full, arc, is_directory in entries:
            if is_directory:
                add_directory(zf, full, arc)
            else:
                add_file(zf, full, arc)

    file_count = sum(1 for _, _, is_directory in entries if not is_directory)
    print(f"已打包 {file_count} 个文件、{len(entries) - file_count} 个目录 -> {out}")
    for old, new in repairs:
        print(f"  文件名修复：{old} -> {new}")

    # ---- 打包后自检 ----
    with zipfile.ZipFile(out) as zf:
        names = zf.namelist()
    problems = []
    for name in names:
        leaf = name.rstrip("/").split("/")[-1]
        if repair_name(leaf) != leaf or repair_arcname(name) != name:
            problems.append(f"条目名仍含双重编码乱码：{name}")
    for key in KEY_CHINESE_FILES:
        if key not in names:
            problems.append(f"缺少关键中文文件：{key}")
    chinese = [n for n in names if any("\u4e00" <= ch <= "\u9fff" for ch in n)]
    print(f"自检：共 {len(names)} 个条目，其中中文名条目 {len(chinese)} 个")
    for key in KEY_CHINESE_FILES:
        print(f"  关键文件核对：{key} -> {'存在' if key in names else '缺失'}")
    if problems:
        for p in problems:
            print(f"自检失败：{p}")
        return 1
    print("自检通过：中文文件名可正确解码，Unix 权限已显式记录。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
