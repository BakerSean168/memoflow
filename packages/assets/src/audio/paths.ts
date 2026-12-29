/**
 * 音频资源相对路径清单
 *
 * 本模块不导入任何二进制资源，供 Electron 主进程等只需要文件系统路径的
 * 消费者使用，避免音频被内联进打包产物。
 */

export const audioAssetPaths = {
  alertSound: './notifications/alert.wav',
  defaultSound: './notifications/default.wav',
  errorSound: './notifications/error.wav',
  reminderSound: './notifications/reminder.wav',
  successSound: './notifications/success.wav',
} as const;

export type AudioAssetKey = keyof typeof audioAssetPaths;
