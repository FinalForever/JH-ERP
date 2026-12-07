import packageJson from '../../package.json';

/** 当前服务端构建版本，作为 Web/Windows 与移动 App 查询的唯一来源。 */
export const SERVER_VERSION = packageJson.version;
