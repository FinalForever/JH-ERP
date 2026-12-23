'use strict';

const fs = require('fs');
const path = require('path');

/**
 * electron-builder afterPack 钩子：
 * desktop/package.json 为避开非管理员 Windows 解压 winCodeSign 软链报错保留了
 * signAndEditExecutable: false，这会导致 electron-builder 跳过 rcedit，
 * 使主程序 .exe 与桌面快捷方式仍显示默认的 Electron 原子图标。
 * 此处直接使用已随 electron-builder 锁定的纯 JS 库 resedit 写入 assets/icon.ico，
 * 既不下载 winCodeSign，也无软链权限依赖。
 */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const productFilename = context.packager?.appInfo?.productFilename;
  if (!productFilename) return;

  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  if (!fs.existsSync(exePath) || !fs.existsSync(iconPath)) {
    console.warn(`[afterPack] skip icon patch (missing file): exe=${exePath}, icon=${iconPath}`);
    return;
  }

  let ResEdit;
  try {
    ResEdit = require('resedit');
  } catch {
    ResEdit = await import('resedit');
  }
  if (ResEdit && ResEdit.default && !ResEdit.NtExecutable) {
    ResEdit = ResEdit.default;
  }

  const exeData = fs.readFileSync(exePath);
  const exe = ResEdit.NtExecutable.from(exeData, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));
  const iconDataList = iconFile.icons.map((item) => item.data);

  const existingGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  if (existingGroups.length > 0) {
    for (const group of existingGroups) {
      ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
        res.entries,
        group.id,
        group.lang,
        iconDataList,
      );
    }
  } else {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      1,
      1033,
      iconDataList,
    );
  }

  res.outputResource(exe);
  const newBinary = exe.generate();
  fs.writeFileSync(exePath, Buffer.from(newBinary));
  console.log(`[afterPack] embedded ${path.basename(iconPath)} (${iconDataList.length} icons) into ${path.basename(exePath)}`);
};
