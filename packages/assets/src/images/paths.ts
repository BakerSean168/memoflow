/**
 * 图片资源相对路径清单
 *
 * 本模块不导入任何二进制资源，供 Electron 主进程等只需要文件系统路径的
 * 消费者使用，避免图片被内联进打包产物。
 */

export const imageAssetPaths = {
  // Logos
  logo: './logos/MemoFlow.svg',
  logo16: './logos/MemoFlow-16.png',
  logo24: './logos/MemoFlow-24.png',
  logo32: './logos/MemoFlow-32.png',
  logo48: './logos/MemoFlow-48.png',
  logo64: './logos/MemoFlow-64.png',
  logo72: './logos/MemoFlow-72.png',
  logo96: './logos/MemoFlow-96.png',
  logo128: './logos/MemoFlow-128.png',
  logo180: './logos/MemoFlow-180.png',
  logo192: './logos/MemoFlow-192.png',
  logo256: './logos/MemoFlow-256.png',
  logo512: './logos/MemoFlow-512.png',
  logo1024: './logos/MemoFlow-1024.png',
  logoIco: './logos/MemoFlow.ico',
  logoIcns: './logos/MemoFlow.icns',
  trayWin16: './logos/MemoFlow-Tray-Windows-16.png',
  trayWin32: './logos/MemoFlow-Tray-Windows-32.png',
  // Avatars
  defaultAvatar: './avatars/profile1.png',
} as const;

export type ImageAssetKey = keyof typeof imageAssetPaths;
