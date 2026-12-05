# 内置打印字体

- `jh-print-sans.woff2`：字体名 **JHPrint Sans SC**，由 Noto Sans SC（Google Fonts 可变字体 `NotoSansSC[wght].ttf`）实例化为 500 字重、
  子集化为 GBK 全部汉字（约 2.18 万字形）+ ASCII/拉丁补充/中文标点/全角符号/制表符，改名后打包为 woff2（约 3 MB）。
- 许可：SIL Open Font License 1.1（见同目录 `OFL.txt`）。原字体保留字体名 "Source"，本修改版未使用该名称。
- 用途：针式打印默认字体（笔画比系统宋体粗，避免 180/360dpi 下细横笔缺点）。`desktop/fonts/` 里是 Windows 客户端随安装包携带的同一文件（测试校验两份一致）。
- 重新生成：`fontTools.varLib.instancer` 取 wght=500 → `fontTools.subset`（unicodes = 能编码为 GBK 的 U+4E00–9FFF + 符号区，flavor=woff2，保留 hinting）→ name 表改为 JHPrint Sans SC。
