import { gateConfigFromRuntime, sendRuntimeFromSettings } from "@/channels";
import { setSendGateConfigProvider } from "@/channels/sendGate";
import { setMusePrivacyGateMessageProvider, setMusePrivacyIdentityProvider, setMusePrivacySettingsProvider } from "@/lib/museChatPrivacy";
import { setAiPrivacyPolicyProvider } from "@/lib/aiPrivacy";
import { setPlaybookConversationsProvider } from "@/lib/aiPlaybooks";
import {
  getLocaleVersion,
  normalizeLocale,
  subscribeLocaleChanges,
  translate,
} from "../i18n/runtime.ts";
import { create } from "zustand";
import type { AppState, AppSettings, SliceContext } from "./types";
import { calcStats } from "./calcStats";
import { defaultSettings } from "./settingsDefaults";
import { createUiSlice } from "./uiSlice";
import { createMessageActionsSlice } from "./messageActionsSlice";
import { createIngestSlice } from "./ingestSlice";
import { createSettingsActionsSlice } from "./settingsActionsSlice";
import { createBootSlice } from "./bootSlice";
import { createSavedMessagesSlice } from "./savedMessagesSlice";
import { createBroadcastSlice } from "./broadcastSlice";
import { createActionMixins } from "./actionMixins";
import { updateMessageIndex } from "./messageIndex";
import { persist } from "./persist";

export const useAppStore = create<AppState>((set, get) => {
  const ctx: SliceContext = { set, get };
  const mixins = createActionMixins(ctx);

  return {
    phones: [],
    contacts: [],
    chats: [],
    messages: [],
    followUps: [],
    scheduledMessages: [],
    activities: [],
    settings: defaultSettings as AppSettings,
    broadcastCampaigns: [],
    stats: calcStats([], [], [], []),
    selectedPhoneId: null,
    selectedContactId: null,
    selectedChatId: null,
    selectedThreadAccount: null,
    sidebarTab: "chats",
    aiSuggestions: [],
    draftReply: "",
    draftReplyByChatId: {},
    activeNav: "chats",
    settingsOpen: false,
    secretSaveStatus: "idle",
    updateAvailableVersion: null,
    settingsCategory: "connection",
    commandOpen: false,
    baileysLoginOpen: false,
    focusMessageId: null,
    baileysUi: {
      connection: "starting",
      userName: null,
      hasQr: false,
      labelsByAccountId: {},
      chatLabelIdsByAccountId: {},
    },
    peerPresenceByKey: {},
    crmPanelCollapsed: true,
    crmPanelTab: "customer",
    chatListFilter: "all",
    toasts: [],
    confirmDialog: null,
    bridge: {
      connected: false,
      host: "127.0.0.1",
      port: 17890,
      deviceName: null,
      transport: null,
      lastError: null,
      tauriUnavailable: false,
      updatedAt: 0,
    },
    messagesByChatId: {},
    unreadHoldUntilByChatId: {},
    hydrated: false,
    uiReady: false,
    i18nRevision: getLocaleVersion(),

    ...createUiSlice(ctx),
    ...createMessageActionsSlice(ctx),
    ...createIngestSlice(ctx),
    ...createSettingsActionsSlice(ctx),
    ...createBootSlice(ctx),
    ...createSavedMessagesSlice(ctx),
    ...createBroadcastSlice(ctx),

    ...mixins.activityActions,
    ...mixins.contactActions,
    ...mixins.contactCreationActions,
    ...mixins.followUpActions,
    ...mixins.chatFolderActions,
    ...mixins.contactWorkspaceActions,
    ...mixins.savedMessageMetadataActions,
    ...mixins.saveMessageAction,
    ...mixins.contactMergeActions,
  };
});

setPlaybookConversationsProvider(useAppStore.getState);

setSendGateConfigProvider(() => {
  const state = useAppStore.getState();
  return gateConfigFromRuntime(sendRuntimeFromSettings(state.settings, state.messages));
});

// 所有草稿入口（输入、AI、跨号窗口及发送清理）共用既有数据库落盘。
useAppStore.subscribe((state, prev) => {
  if (state.hydrated && state.draftReplyByChatId !== prev.draftReplyByChatId) {
    persist(() => useAppStore.getState());
  }
});

useAppStore.subscribe((state, prev) => {
  if (state.messages === prev.messages) return;
  const index = updateMessageIndex(state.messages, state.messagesByChatId);
  if (index !== state.messagesByChatId) useAppStore.setState({ messagesByChatId: index });
});

let privacyContacts: AppState['contacts']|undefined,privacyAccounts: AppSettings['waAccounts']|undefined;
let privacyIdentities: (AppState['contacts'][number]|AppSettings['waAccounts'][number])[]=[];
setMusePrivacyIdentityProvider(() => {
  const state = useAppStore.getState();
  if (!state.hydrated) throw Error("本机联系人尚未加载，未发送给 Muse");
  if(privacyContacts!==state.contacts||privacyAccounts!==state.settings.waAccounts){
    privacyContacts=state.contacts;privacyAccounts=state.settings.waAccounts;
    privacyIdentities=[...state.contacts,...state.settings.waAccounts];
  }
  return privacyIdentities;
});
setMusePrivacySettingsProvider(() => useAppStore.getState().settings.musePrivacyByAccountId);
setMusePrivacyGateMessageProvider(() => translate(normalizeLocale(useAppStore.getState().settings.uiLanguage), "muse.privacyGate"));
setAiPrivacyPolicyProvider(() => {
  const { settings } = useAppStore.getState();
  return {
    terms: settings.museBlockedTerms,
    redaction: translate(normalizeLocale(settings.uiLanguage), "aiPrivacy.redaction"),
  };
});

subscribeLocaleChanges(() => {
  useAppStore.setState({ i18nRevision: getLocaleVersion() });
});

export { flushPersist } from "./persist";

export type {
  AppState,
  AppSettings,
  NavId,
  ChatListFilter,
  ToastTone,
  ToastItem,
  ConfirmTone,
  ConfirmRequest,
  BridgeRuntime,
  QuickReply,
  ChatFolder,
  ChatFolderClone,
  SalesStage,
} from "./types";
