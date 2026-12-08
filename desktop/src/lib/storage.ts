/**
 * 统一持久化入口：
 * - Tauri 桌面壳 → SQLite（rusqlite，本机 app_data/wap-plus.db）
 * - 浏览器预览 → IndexedDB（+ localStorage 备份）
 *
 * 首次在 Tauri 打开时，若 SQLite 为空会尝试从 IndexedDB 迁移。
 */

import {
  clearAppState as idbClear,
  idbDelPrefix,
  loadAppState as idbLoad,
  saveAppState as idbSave,
} from "@/lib/idb";
import { isTauri } from "@/lib/bridge";
import { clearMediaCache } from "@/lib/mediaCache";
import type { ChatPreview, Message } from "@/types/crm";

export type StorageEngine = "sqlite" | "idb" | "none";

let engine: StorageEngine = "none";
let engineResolved = false;
let engineResolvePromise: Promise<StorageEngine> | null = null;
let snapshotRowDeltas = false;

/** 上次成功落盘的重量缓存，避免每次 save 前全量 db_load */
let lastSavedWeight = 0;
let lastSavedMsgCount = 0;
let lastSavedChatCount = 0;
let lastSavedContactCount = 0;

async function tryInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

/** Tauri 的 Result<(), _> 会解析为 null，不能拿返回值判断是否成功。 */
async function tryInvokeOk(
  cmd: string,
  args?: Record<string, unknown>
): Promise<boolean> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke(cmd, args);
    return true;
  } catch (error) {
    console.error(
      `[ipc] ${cmd} failed:`,
      error instanceof Error ? error.message : error
    );
    return false;
  }
}

const ASCII_BASE64_DATA_URL_PREFIX_RE = /^data:[ -~]{1,120};base64,/i;

/** Normalizes lone UTF-16 surrogates for Rust JSON while skipping large ASCII Base64 data URLs. */
export function normalizeSnapshotText(value: unknown): unknown {
  if (typeof value === "string") {
    if (!value) return value;
    if (
      value.length > 256 &&
      ASCII_BASE64_DATA_URL_PREFIX_RE.test(value.slice(0, 130))
    ) {
      return value;
    }
    return value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
  }
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let normalizedArray: unknown[] | undefined;
    for (let index = 0; index < value.length; index++) {
      const entry = value[index];
      const normalizedEntry = normalizeSnapshotText(entry);
      if (normalizedEntry !== entry) {
        normalizedArray ??= value.slice();
        normalizedArray[index] = normalizedEntry;
      }
    }
    return normalizedArray ?? value;
  }
  const sourceRecord = value as Record<string, unknown>;
  let normalizedRecord: Record<string, unknown> | undefined;
  for (const propertyKey of Object.keys(sourceRecord)) {
    const entry = sourceRecord[propertyKey];
    const normalizedEntry = normalizeSnapshotText(entry);
    if (normalizedEntry !== entry) {
      normalizedRecord ??= { ...sourceRecord };
      normalizedRecord[propertyKey] = normalizedEntry;
    }
  }
  return normalizedRecord ?? value;
}

async function saveSqliteSnapshot(snapshot: Record<string, unknown>): Promise<void> {
  // JS 可持有半个 UTF-16 字符；Rust JSON 不接受。只修复异常码元，保留正常 emoji 和内存原值。
  snapshot = normalizeSnapshotText(snapshot) as Record<string, unknown>;
  const { invoke } = await import("@tauri-apps/api/core");
  for (let attempt = 0; ; attempt++) {
    try {
      await invoke("db_save", { snapshot });
      return;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // SQLite 事务失败会回滚；仅锁占用可安全重试同一块，其他错误保留原因。
      if (attempt < 2 && /\bSQLITE_(?:BUSY|LOCKED)\b|database (?:table )?is (?:locked|busy)/i.test(reason)) {
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
        continue;
      }
      throw new Error(`SQLite 数据保存失败：${reason}`, { cause: error });
    }
  }
}

export function getStorageEngine(): StorageEngine {
  return engine;
}

export function canPersistRowDeltas(): boolean {
  // 历史合并需要完整会话列表校验归属，并与冷历史迁移一起提交。
  return snapshotRowDeltas && pendingChatMessageRemaps.size === 0 && pendingChatAccountRemaps.size === 0;
}

export async function resolveStorageEngine(): Promise<StorageEngine> {
  if (engineResolved) return engine;
  if (!engineResolvePromise) {
    engineResolvePromise = tryInvoke<{ engine?: string; snapshotRowDeltas?: boolean }>("db_info").then(
      (info) => {
        // 桌面版探测失败也不能降级到 IndexedDB：那会把写入放到另一套库，
        // 下一次启动从 SQLite 读取时，用户刚保存的数据就像消失了一样。
        engine = info?.engine === "sqlite" || isTauri() ? "sqlite" : "idb";
        snapshotRowDeltas = engine === "sqlite" && info?.snapshotRowDeltas === true;
        engineResolved = true;
        return engine;
      }
    );
  }
  return engineResolvePromise;
}

/** 前端 PersistSlice 形状（与 store 对齐） */
export type PersistDirtyFlags = {
  drafts?: boolean;
  phones?: boolean;
  contacts?: boolean;
  chats?: boolean;
  messages?: boolean;
  followUps?: boolean;
  activities?: boolean;
  settings?: boolean;
  broadcastCampaigns?: boolean;
};

export interface PersistedAppState {
  phones: unknown[];
  contacts: unknown[];
  chats: unknown[];
  messages: unknown[];
  /** 完整内存消息数；增量 messages 不能用于判断整库是否被清空。 */
  messageCount?: number;
  contactCount?: number;
  chatCount?: number;
  /** 字段存在时对应数组仅含变更行，字段值是明确删除的 id。 */
  rowDeltas?: { contacts?: string[]; chats?: string[] };
  followUps: unknown[];
  activities?: unknown[];
  settings: unknown;
  /** 克制群发战役（与 store 对齐；SQLite 经 settings 旁路键或顶层字段） */
  broadcastCampaigns?: unknown[];
  draftReplyByChatId?: Record<string, string>;
  /** 表级脏标记：SQLite save 可跳过未脏表 */
  dirty?: PersistDirtyFlags;
  /** SQLite 增量保存时需要真正删除的消息。 */
  deletedMessageIds?: string[];
  /** 备份恢复等完整快照：消息表以本次快照为准。 */
  replaceMessages?: boolean;
  chatMessageRemaps?: ChatMessageRemap[];
  chatAccountRemaps?: ChatAccountRemap[];
}

type ChatMessageRemap = { fromChatId: string; toChatId: string; contactId: string; accountId: string };
type ChatAccountRemap = { chatId: string; fromAccountId: string; toAccountId: string };
type ChatRemapTarget = Pick<ChatPreview, "id" | "contactId" | "accountId" | "phoneId">;
const pendingChatMessageRemaps = new Map<string, ChatMessageRemap>();
const pendingChatAccountRemaps = new Map<string, ChatAccountRemap>();
// 保存失败后增量基线会重置，删除意图必须留到真正落盘。
const pendingDeletedMessageIds = new Set<string>();

/** 会话合并必须同时迁移尚未加载的磁盘历史，且与会话快照同事务保存。 */
export function registerChatMessageReplacements(
  replacements: ReadonlyMap<string, string>,
  chats: readonly ChatRemapTarget[]
): void {
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  for (const [fromChatId, toChatId] of replacements) {
    const target = byId.get(toChatId);
    if (!target || fromChatId === toChatId) continue;
    const remap = { fromChatId, toChatId, contactId: target.contactId, accountId: target.accountId || target.phoneId || "" };
    for (const [source, pending] of pendingChatMessageRemaps) {
      if (pending.toChatId === fromChatId) pendingChatMessageRemaps.set(source, { ...remap, fromChatId: source });
    }
    pendingChatMessageRemaps.set(fromChatId, remap);
  }
}

export function registerChatAccountReplacements(replacements: readonly ChatAccountRemap[]): void {
  for (const replacement of replacements) {
    const previous = pendingChatAccountRemaps.get(replacement.chatId);
    pendingChatAccountRemaps.set(replacement.chatId, {
      ...replacement,
      fromAccountId: previous?.fromAccountId ?? replacement.fromAccountId,
    });
  }
}

/** Rust AppSnapshot 使用 followUps 字段名 follow_ups */
interface RustSnapshot {
  phones: unknown[];
  contacts: unknown[];
  chats: unknown[];
  messages: unknown[];
  followUps?: unknown[];
  follow_ups?: unknown[];
  activities: unknown[];
  settings: unknown;
  broadcastCampaigns?: unknown[];
  broadcast_campaigns?: unknown[];
  draftReplyByChatId?: Record<string, string>;
  deletedMessageIds?: string[];
  deleted_message_ids?: string[];
  replaceMessages?: boolean;
  replace_messages?: boolean;
}

const SECRET_SETTING_KEYS = ["openaiKey", "groqKey", "geminiKey", "vertexCredential", "deepseekKey", "qwenKey", "zhipuKey", "openrouterKey", "customAiKey", "transcriptionApiKey", "translationApiKey", "bridgeToken"];

function publicSettings(settings: unknown): unknown {
  if (!settings || typeof settings !== "object") return settings;
  const copy = { ...(settings as Record<string, unknown>) };
  for (const key of SECRET_SETTING_KEYS) delete copy[key];
  return copy;
}

function toRust(data: PersistedAppState): Record<string, unknown> {
  // camelCase — 与 Rust #[serde(rename_all = "camelCase")] 对齐
  // broadcastCampaigns：顶层 + 嵌入 settings.__broadcastCampaigns 双写，兼容旧 load 只读 settings
  const d = data.dirty;
  const includeSettings = !d || d.settings || d.broadcastCampaigns;
  const settingsObj =
    includeSettings && data.settings && typeof data.settings === "object"
      ? { ...(publicSettings(data.settings) as Record<string, unknown>) }
      : {};
  if (includeSettings && data.broadcastCampaigns) {
    settingsObj.__broadcastCampaigns = data.broadcastCampaigns;
  }
  const include = (key: keyof PersistDirtyFlags) => !d || d[key];
  return {
    phones: include("phones") ? data.phones ?? [] : [],
    contacts: include("contacts") ? data.contacts ?? [] : [],
    chats: include("chats") ? data.chats ?? [] : [],
    messages: include("messages") ? data.messages ?? [] : [],
    followUps: include("followUps") ? data.followUps ?? [] : [],
    activities: include("activities") ? data.activities ?? [] : [],
    settings: settingsObj,
    broadcastCampaigns: include("broadcastCampaigns")
      ? data.broadcastCampaigns ?? []
      : [],
    draftReplyByChatId: include("drafts") ? data.draftReplyByChatId ?? {} : {},
    deletedMessageIds: data.deletedMessageIds ?? [],
    replaceMessages: data.replaceMessages === true,
    chatMessageRemaps: data.chatMessageRemaps ?? [],
    chatAccountRemaps: data.chatAccountRemaps ?? [],
    rowDeltas: data.replaceMessages ? undefined : data.rowDeltas,
    dirty: d
      ? {
          phones: !!d.phones,
          contacts: !!d.contacts,
          chats: !!d.chats,
          messages: !!d.messages,
          followUps: !!d.followUps,
          activities: !!d.activities,
          settings: !!d.settings || !!d.broadcastCampaigns,
          // 注意：不能反向传染——仅改设置项的保存不得把战役标记为脏，
          // 否则 delta 快照顶层会携带空数组，Rust 端会用它覆盖
          // settings.__broadcastCampaigns 里嵌入的真实群发战役（数据丢失）。
          // 战役改动仍会通过下一行的 settings 正向传染完整重写设置。
          broadcastCampaigns: !!d.broadcastCampaigns,
          drafts: !!d.drafts,
        }
      : undefined,
  };
}

function fromRust(snap: RustSnapshot): PersistedAppState {
  const settings = snap.settings ?? {};
  const fromTop =
    snap.broadcastCampaigns ?? snap.broadcast_campaigns ?? undefined;
  const fromSettings =
    settings &&
    typeof settings === "object" &&
    settings !== null &&
    "__broadcastCampaigns" in (settings as object)
      ? (settings as { __broadcastCampaigns?: unknown }).__broadcastCampaigns
      : undefined;
  // 读出后去掉 settings 内旁路键，避免污染 AppSettings 类型
  let settingsClean = settings;
  if (
    settings &&
    typeof settings === "object" &&
    settings !== null &&
    "__broadcastCampaigns" in (settings as object)
  ) {
    const { __broadcastCampaigns: _drop, ...rest } = settings as Record<
      string,
      unknown
    >;
    settingsClean = rest;
  }
  return {
    phones: snap.phones ?? [],
    contacts: snap.contacts ?? [],
    chats: snap.chats ?? [],
    messages: snap.messages ?? [],
    followUps: snap.followUps ?? snap.follow_ups ?? [],
    activities: snap.activities ?? [],
    settings: settingsClean,
    broadcastCampaigns: (fromTop ?? fromSettings ?? []) as unknown[],
    draftReplyByChatId: snap.draftReplyByChatId ?? {},
  };
}

export async function loadAppState<T = PersistedAppState>(): Promise<T | null> {
  const started = performance.now();
  const eng = await resolveStorageEngine();

  if (eng === "sqlite") {
    // 只有成功读取的 null 才表示空库；IPC/数据库错误必须阻止 hydrate。
    const { invoke } = await import("@tauri-apps/api/core");
    const snap = await invoke<RustSnapshot | null>("db_load");
    if (snap) {
      const data = fromRust(snap);
      rememberSavedWeight(data);
      console.info(
        `[startup] storage ${(performance.now() - started).toFixed(0)}ms engine=sqlite messages=${data.messages?.length ?? 0}`
      );
      return data as T;
    }
    // SQLite 空：尝试从 IDB 迁移一次
    const fromIdb = await idbLoad<PersistedAppState>();
    if (fromIdb && (fromIdb.contacts?.length || fromIdb.phones?.length)) {
      const legacySettings = fromIdb.settings as Record<string, unknown> | undefined;
      if (legacySettings && SECRET_SETTING_KEYS.some(key => legacySettings[key])) {
        // 先确保旧密钥已安全保存，再清除旧明文副本并迁移客户数据。
        const existingSecrets = await loadSecureSecrets();
        if (!existingSecrets && !await saveSecureSecrets(Object.fromEntries(
          SECRET_SETTING_KEYS.map(key => [key, typeof legacySettings[key] === "string" ? legacySettings[key] : ""])
        ) as SecureSecrets)) throw new Error("旧密钥安全迁移失败，请重试");
        await idbSave({ ...fromIdb, settings: publicSettings(fromIdb.settings) });
      }
      try {
        await saveSqliteSnapshot(toRust(fromIdb));
      } catch (error) {
        throw new Error(`IndexedDB 数据迁移到 SQLite 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      console.info("[storage] migrated IndexedDB → SQLite");
      rememberSavedWeight(fromIdb);
      console.info(
        `[startup] storage ${(performance.now() - started).toFixed(0)}ms engine=sqlite-migrated messages=${fromIdb.messages?.length ?? 0}`
      );
      return fromIdb as T;
    }
    return null;
  }

  const idb = await idbLoad<T>();
  if (idb && typeof idb === "object") {
    rememberSavedWeight(idb as unknown as PersistedAppState);
  }
  console.info(
    `[startup] storage ${(performance.now() - started).toFixed(0)}ms engine=idb messages=${(idb as PersistedAppState | null)?.messages?.length ?? 0}`
  );
  return idb;
}

function stateWeight(data: Partial<PersistedAppState> | null | undefined) {
  if (!data) return 0;
  return (
    (data.contactCount ?? data.contacts?.length ?? 0) +
    (data.chatCount ?? data.chats?.length ?? 0) +
    (data.messageCount ?? data.messages?.length ?? 0) +
    (data.phones?.length || 0)
  );
}

function rememberSavedWeight(data: PersistedAppState) {
  lastSavedWeight = stateWeight(data);
  lastSavedMsgCount = data.messageCount ?? data.messages?.length ?? 0;
  lastSavedChatCount = data.chatCount ?? data.chats?.length ?? 0;
  lastSavedContactCount = data.contactCount ?? data.contacts?.length ?? 0;
}

/**
 * 防止空/半空状态把磁盘上的完整 CRM 整库盖掉。
 * 用户清空数据时传 force:true。
 * 防护优先用「上次成功写入」缓存，避免每次 save 全量 db_load（大库极重）。
 */
let saveQueue: Promise<void> = Promise.resolve();

async function saveAppStateNow(
  data: PersistedAppState,
  opts?: { force?: boolean }
): Promise<void> {
  const eng = await resolveStorageEngine();
  if (data.rowDeltas && (eng !== "sqlite" || !snapshotRowDeltas)) {
    throw new Error("当前存储版本不支持记录增量保存，已停止写入");
  }
  const incoming = stateWeight(data);

  if (!opts?.force) {
    // 有缓存：O(1) 防护；无缓存才读盘一次并写入缓存
    let prevW = lastSavedWeight;
    let prevMsg = lastSavedMsgCount;
    let prevChat = lastSavedChatCount;
    let prevContact = lastSavedContactCount;

    if (prevW <= 0) {
      const existing =
        eng === "sqlite"
          ? await (await import("@tauri-apps/api/core")).invoke<RustSnapshot | null>("db_load")
          : await idbLoad<PersistedAppState>();
      const prev = existing
        ? eng === "sqlite"
          ? fromRust(existing as RustSnapshot)
          : (existing as PersistedAppState)
        : null;
      if (prev) {
        rememberSavedWeight(prev);
        prevW = lastSavedWeight;
        prevMsg = lastSavedMsgCount;
        prevChat = lastSavedChatCount;
        prevContact = lastSavedContactCount;
      }
    }

    if (incoming === 0 && prevW > 0) {
      throw new Error("已拦截空状态保存，防止覆盖本地 CRM 数据");
    }

    const msgCrash =
      (data.messageCount ?? data.messages?.length ?? 0) === 0 && prevMsg > 10 &&
      !(eng === "sqlite" && !data.replaceMessages && data.deletedMessageIds?.length);
    const chatCrash =
      (data.chatCount ?? data.chats?.length ?? 0) === 0 && prevChat > 5;
    const contactCrash =
      (data.contactCount ?? data.contacts?.length ?? 0) === 0 && prevContact > 5;
    if (
      prevW >= 20 &&
      incoming < Math.max(5, Math.floor(prevW * 0.1)) &&
      (msgCrash || chatCrash || contactCrash)
    ) {
      console.warn("[storage] blocked suspicious wipe save", {
        incoming,
        prevW,
        msgCrash,
        chatCrash,
        contactCrash,
      });
      throw new Error("已拦截异常缩减的状态保存，防止覆盖本地 CRM 数据");
    }
  }

  if (eng === "sqlite") {
    const messages = data.messages ?? [];
    // 消息量过大时单次 IPC/事务会卡死（138K 条 ≈ 百 MB + 全量 FTS）。
    // 分块 upsert（仅普通保存；备份恢复 replace 语义保持单次全量）。
    const MESSAGE_CHUNK = 1500;
    if (
      messages.length > MESSAGE_CHUNK &&
      !data.replaceMessages &&
      (!data.dirty || data.dirty.messages)
    ) {
      const hasRemaps = Boolean(data.chatMessageRemaps?.length || data.chatAccountRemaps?.length);
      // Validate ownership before writing any message with a proposed new chat/owner.
      for (let i = 0; i < messages.length; i += MESSAGE_CHUNK) {
        const checkpoint = hasRemaps ? i === 0 : i + MESSAGE_CHUNK >= messages.length;
        const part: PersistedAppState = {
          ...data,
          messages: messages.slice(i, i + MESSAGE_CHUNK),
          dirty: checkpoint ? data.dirty : { messages: true },
          deletedMessageIds: checkpoint ? data.deletedMessageIds : [],
          chatMessageRemaps: checkpoint ? data.chatMessageRemaps : [],
          chatAccountRemaps: checkpoint ? data.chatAccountRemaps : [],
          rowDeltas: checkpoint ? data.rowDeltas : undefined,
          replaceMessages: false,
        };
        await saveSqliteSnapshot(toRust(part));
      }
      rememberSavedWeight(data);
      return;
    }
    await saveSqliteSnapshot(toRust(data));
    rememberSavedWeight(data);
    return;
  }

  const drafts = data.draftReplyByChatId ?? (await idbLoad<PersistedAppState>())?.draftReplyByChatId ?? {};
  const persisted = { ...data };
  delete persisted.chatAccountRemaps;
  await idbSave({ ...persisted, draftReplyByChatId: drafts, settings: publicSettings(data.settings) });
  rememberSavedWeight(data);
}

export type SecureSecrets = {
  openaiKey: string;
  groqKey: string;
  geminiKey: string;
  vertexCredential: string;
  openrouterKey: string;
  customAiKey: string;
  transcriptionApiKey: string;
  translationApiKey: string;
  bridgeToken: string;
};

export async function loadSecureSecrets(): Promise<SecureSecrets | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  const secrets = await invoke<{
    openai_key?: string;
    groq_key?: string;
    gemini_key?: string;
    vertex_credential?: string;
    openrouter_key?: string;
    custom_ai_key?: string;
    transcription_api_key?: string;
    translation_api_key?: string;
    bridge_token?: string;
  } | null>("secure_load_secrets");
  return secrets
    ? {
        openaiKey: secrets.openai_key || "",
        groqKey: secrets.groq_key || "",
        geminiKey: secrets.gemini_key || "",
        vertexCredential: secrets.vertex_credential || "",
        openrouterKey: secrets.openrouter_key || "",
        customAiKey: secrets.custom_ai_key || "",
        transcriptionApiKey: secrets.transcription_api_key || "",
        translationApiKey: secrets.translation_api_key || "",
        bridgeToken: secrets.bridge_token || "",
      }
    : null;
}

export async function saveSecureSecrets(
  secrets: SecureSecrets
): Promise<boolean> {
  return tryInvokeOk("secure_save_secrets", {
    secrets: {
      openai_key: secrets.openaiKey,
      groq_key: secrets.groqKey,
      gemini_key: secrets.geminiKey,
      vertex_credential: secrets.vertexCredential,
      openrouter_key: secrets.openrouterKey,
      custom_ai_key: secrets.customAiKey,
      transcription_api_key: secrets.transcriptionApiKey,
      translation_api_key: secrets.translationApiKey,
      bridge_token: secrets.bridgeToken,
    },
  });
}

export function saveAppState(
  data: PersistedAppState,
  opts?: { force?: boolean }
): Promise<void> {
  const chatsById = new Map((data.chats as ChatRemapTarget[]).map(chat => [chat.id, chat]));
  const remaps = data.replaceMessages || (data.dirty && !data.dirty.chats) ? [] : [...pendingChatMessageRemaps.values()]
    .filter((remap) => chatsById.has(remap.toChatId) && !chatsById.has(remap.fromChatId));
  const mergedChatIds = new Set(remaps.map((remap) => remap.fromChatId));
  const accountRemaps = data.replaceMessages || (data.dirty && !data.dirty.chats) ? [] : [...pendingChatAccountRemaps.values()]
    .filter((remap) => chatsById.has(remap.chatId) || mergedChatIds.has(remap.chatId));
  const repairsByChat = new Map(accountRemaps.map(repair => [repair.chatId, repair]));
  const messageRemaps = remaps.map(remap => {
    const target = chatsById.get(remap.toChatId)!;
    const owner = target.accountId || target.phoneId || "";
    const repair = repairsByChat.get(target.id);
    if (owner !== remap.accountId && repair?.fromAccountId === remap.accountId && repair.toAccountId === owner) {
      // The merged-out chat can still own messages on disk when login repairs its target.
      if (!repairsByChat.has(remap.fromChatId)) {
        repairsByChat.set(remap.fromChatId, { ...repair, chatId: remap.fromChatId });
      }
      return { ...remap, contactId: target.contactId, accountId: owner };
    }
    return { ...remap, contactId: target.contactId };
  });
  const run = saveQueue.then(async () => {
    const writesMessages = !data.dirty || data.dirty.messages;
    const restoredIds = new Set(writesMessages && pendingDeletedMessageIds.size
      ? (data.messages || []).map(message => (message as { id?: string }).id)
      : []);
    const deletedIds = writesMessages && !data.replaceMessages
      ? [...new Set([...pendingDeletedMessageIds].filter(id => !restoredIds.has(id)).concat(data.deletedMessageIds || []))]
      : data.deletedMessageIds || [];
    try {
      await saveAppStateNow({
        ...data,
        chatMessageRemaps: messageRemaps.length ? messageRemaps : data.chatMessageRemaps,
        chatAccountRemaps: repairsByChat.size ? [...repairsByChat.values()] : data.chatAccountRemaps,
        deletedMessageIds: deletedIds,
      }, opts);
    } catch (error) {
      if (writesMessages) for (const id of deletedIds) pendingDeletedMessageIds.add(id);
      throw error;
    }
    if (writesMessages) {
      for (const id of [...deletedIds, ...restoredIds]) if (id) pendingDeletedMessageIds.delete(id);
    }
    if (data.replaceMessages) pendingDeletedMessageIds.clear();
  }).then(() => {
    if (data.replaceMessages) pendingChatMessageRemaps.clear();
    for (const remap of remaps) {
      if (pendingChatMessageRemaps.get(remap.fromChatId) === remap) pendingChatMessageRemaps.delete(remap.fromChatId);
    }
    if (data.replaceMessages) pendingChatAccountRemaps.clear();
    for (const remap of accountRemaps) {
      if (pendingChatAccountRemaps.get(remap.chatId) === remap) pendingChatAccountRemaps.delete(remap.chatId);
    }
  });
  saveQueue = run.catch(() => undefined);
  return run;
}

export function waitForPendingSaves(): Promise<void> {
  return saveQueue;
}

async function clearAppStateNow(): Promise<void> {
  const eng = await resolveStorageEngine();
  if (eng === "sqlite") {
    const ok = await tryInvokeOk("db_clear");
    if (!ok) throw new Error("SQLite 数据清空失败");
  }
  await idbClear();
  // 应用数据清空应包含下载媒体和未发送附件草稿，避免重置后磁盘仍留旧文件。
  await clearMediaCache(true);
  await idbDelPrefix("composer-media:");
  await idbDelPrefix("quick-media:");
  if (typeof window !== "undefined") window.dispatchEvent(new Event("wap:quick-media"));
  lastSavedWeight = 0;
  lastSavedMsgCount = 0;
  lastSavedChatCount = 0;
  lastSavedContactCount = 0;
  pendingChatMessageRemaps.clear();
  pendingChatAccountRemaps.clear();
  pendingDeletedMessageIds.clear();
}

export function clearAppState(): Promise<void> {
  const run = saveQueue.then(() => clearAppStateNow());
  saveQueue = run.catch(() => undefined);
  return run;
}

/** 清空某个仍保留会话的完整 SQLite 历史；IDB 由随后状态保存覆盖。 */
export function clearStoredChatMessages(chatId: string): Promise<void> {
  const run = saveQueue.then(async () => {
    const eng = await resolveStorageEngine();
    if (eng !== "sqlite") return;
    const ok = await tryInvokeOk("db_clear_chat_messages", { chatId });
    if (!ok) throw new Error("SQLite 聊天记录清空失败");
  });
  saveQueue = run.catch(() => undefined);
  return run;
}

/** WhatsApp 远端“清空聊天”按 JID 清掉未加载进内存的冷历史。 */
export function clearStoredRemoteMessages(
  remoteJid: string,
  accountId?: string,
  before?: string
): Promise<void> {
  const run = saveQueue.then(async () => {
    const eng = await resolveStorageEngine();
    if (eng !== "sqlite") return;
    const ok = await tryInvokeOk("db_clear_remote_messages", {
      remoteJid,
      accountId: accountId || null,
      before: before || null,
    });
    if (!ok) throw new Error("SQLite 远端聊天记录清空失败");
  });
  saveQueue = run.catch(() => undefined);
  return run;
}

/** 回执同时更新冷历史；与快照保存共用队列。 */
export type StoredMessageAck = Message & { sidebarTail?: boolean };

export function updateStoredMessageAcks(items: import("@shared/protocol").MessageAckItem[], accountId: string): Promise<StoredMessageAck[]> {
  if (!items.length) return Promise.resolve([]);
  const run = saveQueue.then(async () => {
    if (await resolveStorageEngine() !== "sqlite") return [];
    const updated = await tryInvoke<StoredMessageAck[]>("db_update_message_acks", { items, accountId });
    if (!updated) throw new Error("SQLite 消息回执更新失败");
    return updated;
  });
  saveQueue = run.then(() => undefined, () => undefined);
  return run;
}

export function updateStoredMessageEdits(items: import("@shared/protocol").MessageEditItem[], accountId: string): Promise<void> {
  if (!items.length) return Promise.resolve();
  const run = saveQueue.then(async () => {
    if (await resolveStorageEngine() !== "sqlite") return;
    if (!await tryInvokeOk("db_update_message_edits", { items, accountId })) throw new Error("SQLite 消息编辑更新失败");
  });
  saveQueue = run.catch(() => undefined);
  return run;
}

/** 删除未加载进内存的协议消息，兼容本地 id、waMessageId 和 waKey.id。 */
export function deleteStoredMessagesByKeys(
  keys: string[],
  accountId?: string
): Promise<void> {
  const unique = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
  if (!unique.length) return Promise.resolve();
  const run = saveQueue.then(async () => {
    const eng = await resolveStorageEngine();
    if (eng !== "sqlite") return;
    const ok = await tryInvokeOk("db_delete_messages_by_keys", {
      keys: unique,
      accountId: accountId || null,
    });
    if (!ok) throw new Error("SQLite 消息删除落盘失败");
  });
  saveQueue = run.catch(() => undefined);
  return run;
}

export async function getDbInfo(): Promise<Record<string, unknown> | null> {
  const eng = await resolveStorageEngine();
  if (eng !== "sqlite") {
    return { engine: "idb", note: "浏览器预览使用 IndexedDB" };
  }
  return tryInvoke<Record<string, unknown>>("db_info");
}

/** Query the complete SQLite history; query failures must not become an empty reply list. */
export async function findChatsWithInbound(chatIds: string[]): Promise<string[]> {
  if (!chatIds.length || await resolveStorageEngine() !== "sqlite") return [];
  await saveQueue;
  const { invoke } = await import("@tauri-apps/api/core");
  const ids = await invoke<unknown>("db_chats_with_inbound", { chatIds });
  const requested = new Set(chatIds);
  if (!Array.isArray(ids) || !ids.every(id => typeof id === "string" && requested.has(id))) throw new Error("Invalid inbound history result");
  return ids;
}

export async function findLatestChatActivity(chatIds: string[]): Promise<ReadonlyMap<string, number>> {
  const latest = new Map<string, number>();
  if (!chatIds.length || await resolveStorageEngine() !== "sqlite") return latest;
  await saveQueue;
  const { invoke } = await import("@tauri-apps/api/core");
  const rows = await invoke<unknown>("db_latest_conversation_by_chat", { chatIds });
  const requested = new Set(chatIds);
  if (!Array.isArray(rows)) throw new Error("Invalid chat activity result");
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || !requested.has(row[0]) || typeof row[1] !== "string") throw new Error("Invalid chat activity result");
    const at = Date.parse(row[1]);
    if (Number.isFinite(at)) latest.set(row[0], at);
  }
  return latest;
}

export type FullHistoryResult = {
  messages: unknown[];
  activities: unknown[];
};

/** 桌面版完整备份使用；浏览器 IDB 本身就是完整内存快照。 */
export async function loadFullHistory(): Promise<FullHistoryResult | null> {
  const eng = await resolveStorageEngine();
  if (eng !== "sqlite") return null;
  const { invoke } = await import("@tauri-apps/api/core");
  const result = await invoke<FullHistoryResult>("db_load_full_history");
  if (!result || !Array.isArray(result.messages) || !Array.isArray(result.activities)) {
    throw new Error("无法读取完整历史，已停止导出备份");
  }
  return result;
}

export type MessagesPageResult = {
  ok: boolean;
  chatId: string;
  items: unknown[];
  total: number;
  limit: number;
};

async function waitForChatHistory(chatId: string) {
  await saveQueue;
  if ([...pendingChatMessageRemaps.values()].some((remap) => remap.toChatId === chatId)) {
    throw new Error("会话历史合并尚未保存，请稍后重试");
  }
  if (pendingChatAccountRemaps.has(chatId)) {
    throw new Error("会话账号归属修复尚未保存，请稍后重试");
  }
}

export async function loadLatestOutgoingMessage(chatId: string): Promise<Message | null> {
  if (await resolveStorageEngine() !== "sqlite") throw new Error("本地聊天历史不可用");
  await waitForChatHistory(chatId);
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<Message | null>("db_latest_outgoing_message", { chatId });
}

/** SQLite 冷历史分页；浏览器 IDB 无分页时返回 null */
export async function loadMessagesPage(opts: {
  chatId: string;
  beforeSentAt?: string | null;
  beforeId?: string | null;
  limit?: number;
}): Promise<MessagesPageResult | null> {
  const eng = await resolveStorageEngine();
  if (eng !== "sqlite") return null;
  await waitForChatHistory(opts.chatId);
  const page = await tryInvoke<MessagesPageResult>("db_load_messages_page", {
    chatId: opts.chatId,
    beforeSentAt: opts.beforeSentAt ?? null,
    beforeId: opts.beforeId ?? null,
    limit: opts.limit ?? 80,
  });
  if (!page?.ok || !Array.isArray(page.items)) throw new Error("本地聊天历史读取失败，请重试");
  return page;
}

export type SearchMessagesResult = {
  ok: boolean;
  query: string;
  items: unknown[];
  limit: number;
};

/** 全局消息搜索（SQLite 含冷历史）；浏览器返回 null 由前端扫内存 */
export async function searchMessagesInDb(opts: {
  query: string;
  limit?: number;
}): Promise<SearchMessagesResult | null> {
  const eng = await resolveStorageEngine();
  if (eng !== "sqlite") return null;
  return tryInvoke<SearchMessagesResult>("db_search_messages", {
    query: opts.query,
    limit: opts.limit ?? 40,
  });
}

export async function getMessageFromDb(
  id: string
): Promise<unknown | null> {
  const eng = await resolveStorageEngine();
  if (eng !== "sqlite" || !id) return null;
  const res = await tryInvoke<{ ok?: boolean; item?: unknown | null }>(
    "db_get_message",
    { id }
  );
  return res?.item ?? null;
}
