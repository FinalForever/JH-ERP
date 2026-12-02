#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
嘉恒进销存 iOS：CI 构建前只改「App」目标（不影响 Swift Package 依赖目标）的构建设置。

用法：
  python3 mobile/scripts/ci-ios-build-settings.py --version 2.1.14 --build 42
  python3 mobile/scripts/ci-ios-build-settings.py --version 2.1.14 --build 42 \
      --team ABCDE12345 --profile-uuid <描述文件UUID> --identity <证书SHA1>

为什么不用 xcodebuild 命令行覆盖：命令行上的 PROVISIONING_PROFILE_SPECIFIER 等会作用到所有目标（含 SPM 依赖），
导致 “does not support provisioning profiles” 之类的签名错误；只改 App 目标最稳妥。
"""
import argparse
import re
import sys

APP_TARGET_CONFIG_LIST = '504EC3161FED79650016851F'


def set_setting(block: str, key: str, value: str) -> str:
    line_re = re.compile(r'^(\t+)' + re.escape(key) + r' = .*?;\n', re.M)
    formatted = value if re.fullmatch(r'[A-Za-z0-9_.\-/$()]+', value) else '"' + value.replace('"', '\\"') + '"'
    if line_re.search(block):
        return line_re.sub(lambda m: f'{m.group(1)}{key} = {formatted};\n', block, count=1)
    return block.replace('buildSettings = {\n', f'buildSettings = {{\n\t\t\t\t{key} = {formatted};\n', 1)


def apply(pbx: str, settings: dict) -> str:
    list_match = re.search(APP_TARGET_CONFIG_LIST + r' /\* [^*]* \*/ = \{\s*isa = XCConfigurationList;\s*buildConfigurations = \((.*?)\);', pbx, re.S)
    if not list_match:
        raise SystemExit('未找到 App 目标的构建配置列表（project.pbxproj 结构被改动？）')
    config_ids = re.findall(r'([0-9A-F]{24}) /\*', list_match.group(1))
    if not config_ids:
        raise SystemExit('App 目标没有构建配置')
    for config_id in config_ids:
        block_re = re.compile(r'(\t\t' + config_id + r' /\* \w+ \*/ = \{\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = \{\n.*?\n\t\t\t\};)', re.S)
        m = block_re.search(pbx)
        if not m:
            raise SystemExit(f'未找到构建配置 {config_id}')
        block = m.group(1)
        for key, value in settings.items():
            block = set_setting(block, key, value)
        pbx = pbx[:m.start(1)] + block + pbx[m.end(1):]
    return pbx


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--project', default='mobile/ios/App/App.xcodeproj/project.pbxproj')
    parser.add_argument('--version', required=True)
    parser.add_argument('--build', required=True)
    parser.add_argument('--team')
    parser.add_argument('--profile-uuid')
    parser.add_argument('--identity')
    args = parser.parse_args()

    if not re.fullmatch(r'\d+(\.\d+){0,2}', args.version):
        raise SystemExit(f'版本号格式不符合 App Store 要求（x.y.z）：{args.version}')
    if not re.fullmatch(r'\d+(\.\d+){0,2}', args.build):
        raise SystemExit(f'构建号必须是数字：{args.build}')

    settings = {'MARKETING_VERSION': args.version, 'CURRENT_PROJECT_VERSION': args.build}
    if args.team or args.profile_uuid or args.identity:
        if not (args.team and args.profile_uuid and args.identity):
            raise SystemExit('签名模式需要同时提供 --team、--profile-uuid、--identity')
        settings.update({
            'CODE_SIGN_STYLE': 'Manual',
            'DEVELOPMENT_TEAM': args.team,
            'PROVISIONING_PROFILE_SPECIFIER': args.profile_uuid,
            'CODE_SIGN_IDENTITY': args.identity,
            '"CODE_SIGN_IDENTITY[sdk=iphoneos*]"': args.identity,
        })

    with open(args.project, encoding='utf-8') as f:
        pbx = f.read()
    pbx = apply(pbx, settings)
    with open(args.project, 'w', encoding='utf-8') as f:
        f.write(pbx)
    print('已更新 App 目标构建设置：' + ', '.join(k for k in settings))
    return 0


if __name__ == '__main__':
    sys.exit(main())
