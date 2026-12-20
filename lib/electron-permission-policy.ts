// Electron 渲染层 Web 权限策略（纯函数，无 Electron 依赖，便于单测）
// 背景：未设置 setPermissionRequestHandler 时 Electron 默认放行全部 Web 权限请求
// （摄像头/麦克风/定位/通知/剪贴板写入/MIDI/全屏…）。本应用实际只需要两类：
//   1) 麦克风音频采集（语音作答 / 口述，navigator.mediaDevices.getUserMedia({ audio })）
//   2) 纯文本剪贴板写入（复制命令，navigator.clipboard.writeText → clipboard-sanitized-write）
// 其余一律拒绝；且只信任主进程 KNOWN_WINDOWS 中登记的本应用窗口。

/** 应用自身页面来源：file:// 页面或本机 widget 服务（127.0.0.1 / localhost）。 */
const APP_ORIGIN = /^(file:\/\/|http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$))/i;

export interface PermissionRequest {
  /** Electron 权限名，如 media / clipboard-sanitized-write / notifications / geolocation */
  permission: string;
  /** media 权限细分的媒体类型：audio / video / unknown（空/缺省按"未指明"处理） */
  mediaTypes?: string[];
  /** 发起请求的页面来源（file://… 或 http://127.0.0.1:…） */
  requestingUrl?: string;
}

export interface PermissionContext {
  /** 请求者是否为主进程登记过的本应用窗口（KNOWN_WINDOWS） */
  trusted: boolean;
}

/**
 * 判定单次权限请求是否放行。
 * - 非受信窗口：一律拒绝（防被注入内容 / 非预期 webContents 提权）
 * - 来源不是本应用页面：一律拒绝（防被导航到外部页面后申请权限）
 * - media：仅音频（语音作答）；含 video / unknown 或其他类型即拒绝（摄像头、屏幕共享）
 * - clipboard-sanitized-write：允许（复制命令文本）
 * - 其他全部拒绝（notifications / geolocation / midi / openExternal / pointerLock / fullscreen…）
 */
export function decidePermission(req: PermissionRequest | null | undefined, ctx: PermissionContext | null | undefined): boolean {
  if (!ctx || ctx.trusted !== true) return false;
  const url = String(req?.requestingUrl || "");
  if (url && !APP_ORIGIN.test(url)) return false;
  const permission = String(req?.permission || "");
  if (permission === "media") {
    const types = Array.isArray(req?.mediaTypes) ? req!.mediaTypes : [];
    // 空数组视作未指明（部分 Electron 版本对纯音频请求不填 mediaTypes）→ 放行；
    // 只要出现非 audio 类型（video/unknown/…）就拒绝。
    return types.every((t) => t === "audio");
  }
  if (permission === "clipboard-sanitized-write") return true;
  return false;
}
