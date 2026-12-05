/**
 * 桌面系统通知。
 * - Tauri 环境：走 tauri-plugin-notification，弹出真正的 Windows/macOS 系统 toast
 *   （带应用图标、进系统通知中心）。点击「打开会话」动作按钮跳对应聊天。
 * - 浏览器开发：回退 Web Notification API。
 * 与业务解耦：调用方只传标题正文。
 */

import { notificationAvatar, notificationImageBytes } from "@/lib/notificationAvatar";

type PluginNotification = typeof import("@tauri-apps/plugin-notification");
type PluginOptions = import("@tauri-apps/plugin-notification").Options;

const OPEN_ACTION_TYPE = "wap-open-chat";
const DOWNLOAD_ACTION_TYPE = "wap-open-downloads";
const CLOUD_ACTION_TYPE = "wap-cloud-upload";

let pluginApi: PluginNotification | null = null;
let pluginChecked = false;

async function loadPlugin(): Promise<PluginNotification | null> {
  if (pluginChecked) return pluginApi;
  pluginChecked = true;
  try {
    if (
      typeof window === "undefined" ||
      !("__TAURI_INTERNALS__" in window)
    ) {
      return null;
    }
    const mod = await import("@tauri-apps/plugin-notification");
    if (!mod?.sendNotification) return null;
    pluginApi = mod;
    return mod;
  } catch {
    return null;
  }
}

/** Tauri 原生通知是否就绪（仅用于外部判断） */
export async function isNativeNotificationReady(): Promise<boolean> {
  return (await loadPlugin()) !== null;
}

/** 注册「打开会话」动作类型（一次即可；macOS 必用，Windows 尽力支持） */
let actionTypeReady: Promise<boolean> | null = null;
function ensureActionType(plugin: PluginNotification): Promise<boolean> {
  if (!actionTypeReady) {
    actionTypeReady = plugin
      .registerActionTypes([
        {
          id: OPEN_ACTION_TYPE,
          actions: [{ id: "open", title: "打开会话" }],
        },
        {
          id: DOWNLOAD_ACTION_TYPE,
          actions: [{ id: "open", title: "打开下载文件夹" }],
        },
        {
          id: CLOUD_ACTION_TYPE,
          actions: [{ id: "open", title: "查看上传" }],
        },
      ])
      .then(() => true)
      .catch(() => false);
  }
  return actionTypeReady;
}

/** 点击动作 → 打开对应聊天：按通知 group（= 调用方 tag）路由 */
const pendingOpenByKey = new Map<string, () => void>();
let actionListenerReady = false;
let windowsActionListener:Promise<void>|null = null;

function ensureWindowsActionListener():Promise<void>{
  return windowsActionListener ||= import("@tauri-apps/api/event").then(async({listen})=>{
    await listen<string>("wapplus://notification-click",event=>{
      const cb=pendingOpenByKey.get(event.payload);if(!cb)return;
      pendingOpenByKey.delete(event.payload);try{cb();}catch{/* ignore */}
    });
  }).catch(error=>{windowsActionListener=null;throw error;});
}
export function registerDesktopNotifyAction(tag:string,onClick:(()=>void)|null){
  if(!onClick){pendingOpenByKey.delete(tag);return;}
  pendingOpenByKey.set(tag,onClick);ensureActionListener();
  if(typeof window!=="undefined"&&"__TAURI_INTERNALS__" in window)void ensureWindowsActionListener().catch(()=>{});
}

async function sendWindowsBranded(opts: DesktopNotifyOpts): Promise<boolean> {
  try {
    const {invoke}=await import("@tauri-apps/api/core");
    await ensureWindowsActionListener();
    if (opts.action !== "downloads" && opts.onClick && opts.tag) pendingOpenByKey.set(opts.tag, opts.onClick);
    const avatarBytes = notificationImageBytes(opts.avatarUrl);
    return await invoke<boolean>("show_windows_branded_notification", {
      title: opts.title || "WAP Plus CRM",
      body: opts.body || "",
      tag: opts.tag,
      avatarBytes,
      unreadCount: opts.unreadCount,
      openDownloadFolder: opts.action === "downloads",
      actionLabel: opts.actionLabel,
    });
  } catch {
    return false;
  }
}

function ensureActionListener() {
  if (actionListenerReady) return;
  actionListenerReady = true;
  void loadPlugin().then((plugin) => {
    if (!plugin) return;
    plugin
      .onAction((notification) => {
        const group = (notification as { group?: string }).group;
        if (!group) return;
        const cb = pendingOpenByKey.get(group);
        if (!cb) return;
        pendingOpenByKey.delete(group);
        try {
          cb();
        } catch {
          /* ignore */
        }
      })
      .catch(() => undefined);
  });
}

export async function getNotifyPermission(): Promise<"granted" | "not-granted" | "unavailable"> {
  const plugin = await loadPlugin();
  if (plugin) {
    try { return await plugin.isPermissionGranted() ? "granted" : "not-granted"; }
    catch { return "unavailable"; }
  }
  if (typeof Notification === "undefined") return "unavailable";
  return Notification.permission === "granted" ? "granted" : "not-granted";
}

export async function ensureNotifyPermission(): Promise<boolean> {
  if (nativePermissionGranted) return true;
  const plugin = await loadPlugin();
  if (plugin) {
    try {
      let granted = await plugin.isPermissionGranted();
      if (!granted) {
        granted = (await plugin.requestPermission()) === "granted";
      }
      if (granted) nativePermissionGranted = true;
      return granted;
    } catch {
      return false;
    }
  }

  // 浏览器回退
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return false;
  }
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  if (permissionAsked) return false;
  permissionAsked = true;
  try {
    const r = await Notification.requestPermission();
    return r === "granted";
  } catch {
    return false;
  }
}

let permissionAsked = false;
let nativePermissionGranted = false;

export type DesktopNotifyOpts = {
  title: string;
  body?: string;
  tag?: string;
  /** 点击通知（或「打开会话」动作按钮）时的回调 */
  onClick?: () => void;
  silent?: boolean;
  avatarUrl?: string;
  /** Contact name for the initials fallback; omit in hidden-identity mode. */
  avatarName?: string;
  unreadCount?: number;
  /** 下载通知在 Windows 原生侧打开文件夹，不拉起聊天窗口。 */
  action?: "downloads" | "cloud-upload";
  actionLabel?: string;
};

async function sendNative(opts: DesktopNotifyOpts): Promise<boolean> {
  const plugin = await loadPlugin();
  if (!plugin) return false;
  try {
    if (!nativePermissionGranted) {
      let granted = await plugin.isPermissionGranted();
      if (!granted) {
        granted = (await plugin.requestPermission()) === "granted";
      }
      if (!granted) return false;
      nativePermissionGranted = true;
    }

    // Windows 使用自适应模板；其它桌面系统继续走 Tauri 插件。
    if (await sendWindowsBranded(opts)) return true;

    if (opts.onClick) {
      await ensureActionType(plugin);
      ensureActionListener();
      if (opts.tag) pendingOpenByKey.set(opts.tag, opts.onClick);
    }

    const payload: PluginOptions = {
      title: opts.title || "WAP Plus CRM",
      body: opts.body || "",
    };
    // group 用作 Windows/macOS 的线程分组；同时是我们路由点击回会话的键
    if (opts.tag) payload.group = opts.tag;
    if (opts.onClick) payload.actionTypeId = opts.action === "downloads" ? DOWNLOAD_ACTION_TYPE : opts.action === "cloud-upload" ? CLOUD_ACTION_TYPE : OPEN_ACTION_TYPE;

    plugin.sendNotification(payload);
    return true;
  } catch {
    return false;
  }
}

function sendWeb(opts: DesktopNotifyOpts): boolean {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return false;
  }
  if (Notification.permission !== "granted") return false;
  try {
    const n = new Notification(opts.title || "WAP Plus CRM", {
      body: opts.body || "",
      tag: opts.tag || undefined,
      silent: Boolean(opts.silent),
      icon: opts.avatarUrl,
    });
    if (opts.onClick) {
      n.onclick = () => {
        try {
          window.focus();
          opts.onClick?.();
        } catch {
          /* ignore */
        }
        try {
          n.close();
        } catch {
          /* ignore */
        }
      };
    }
    return true;
  } catch {
    return false;
  }
}

export async function showDesktopNotify(
  opts: DesktopNotifyOpts
): Promise<boolean> {
  const ok = await ensureNotifyPermission();
  if (!ok) return false;
  opts = { ...opts, avatarUrl: await notificationAvatar(opts.avatarUrl, opts.avatarName) };
  // 原生优先；浏览器开发环境回退 Web Notification
  const native = await sendNative(opts);
  if (native) return true;
  return sendWeb(opts);
}
