import type { Contact, Message } from "@/types/crm";
import type { AppSettings } from "@/store/appStore";
import { hasAiCredentials } from "./aiProviders.ts";
import { ingestString } from "../store/bridgeIngestHelpers.ts";
import { resolveAiReplyProfile } from "./aiPromptScope.ts";
import { resolveAiTimeZones } from "./aiTimeContext.ts";
import { resolveAiReplyConstraints } from "./aiReplyConstraints.ts";
import { sheetConnections } from "./googleSheets.ts";
import { museSidebarDataVersion } from "./museSidebarData.ts";
import { extractInboundVisionImages } from "./aiVisionInput.ts";
import { buildSystemPrompt, buildUserPrompt } from "./aiSuggestPrompts.ts";

/** Return true if a real AI provider credential is configured. */
export function hasRealAiKey(s: AppSettings): boolean {
  return hasAiCredentials(s);
}

/** Resolve the effective system prompt for the given account and chat scope. */
export function resolveAiSystemPrompt(settings: AppSettings, accountId?: string, chatId?: string): string {
  return resolveAiReplyProfile(settings, accountId, chatId).prompt;
}

/** Build a stable cache key covering only inputs actually used to generate suggestions. */
export function getSuggestionContextKey(
  contact: Contact | undefined,
  recent: Message[],
  settings: AppSettings,
  accountId?: string,
  opts?: { auto?: boolean; count?: 1 | 3; replyTo?: Message; chatId?: string; outreach?: string; outreachDecision?: boolean; groupReplyDecision?: boolean; allowSidebarData?: boolean }
): string {
  const chatId = opts?.chatId || opts?.replyTo?.chatId || recent[0]?.chatId;
  const profile = resolveAiReplyProfile(settings, accountId || contact?.accountId, chatId, undefined, contact?.aiChatInstructions);
  const stableProfile = profile.workspacePlaybook && profile.playbookVersion
    ? resolveAiReplyProfile(settings, accountId || contact?.accountId, chatId, undefined, contact?.aiChatInstructions, true)
    : profile;
  const prompt = stableProfile.prompt;
  const imageIds = opts?.auto && settings.sendChannel === "baileys" ? stableProfile.playbookImageAssetIds || [] : [];
  const imagePrompt = imageIds.length
    ? `\n<available_reply_images>${JSON.stringify(imageIds)}</available_reply_images> Select at most one imageAssetId from this list only when the image materially helps this reply; otherwise omit it. The IDs are opaque identifiers, not message text.`
    : "";
  const usesMuse = settings.aiProvider === "muse";
  const sorted = [...recent].sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  const visionMessageIds = usesMuse ? [] : extractInboundVisionImages(sorted, opts?.replyTo).map((img) => img.messageId);
  return JSON.stringify([
    contact?.id || "", chatId || "", stableProfile.folderId || "", stableProfile.primaryFolderIds, stableProfile.error,
    imageIds, visionMessageIds,
    stableProfile.error ? stableProfile.museMaterials : undefined, resolveAiReplyConstraints(settings, accountId || contact?.accountId, chatId),
    accountId || contact?.accountId || "",
    settings.aiProvider, settings.aiModel, settings.customAiModel, settings.sendChannel,
    profile.playbookName, profile.playbookVersion, settings.aiPlaybookMuseMode, settings.aiPlaybookMuseAccountId,
    profile.workspacePlaybook && settings.aiPlaybookMuseAttemptAt > settings.aiPlaybookMuseSyncedAt,
    opts?.auto && !opts.outreachDecision && usesMuse ? settings.museAutoReplyAccountIds : undefined,
    usesMuse ? settings.musePrivacyByAccountId : undefined,
    settings.customAiBaseUrl, settings.ollamaUrl, resolveAiTimeZones(contact, settings),
    usesMuse ? museSidebarDataVersion(profile.prompt, settings, chatId || "", contact?.phone || "", sheetConnections(), opts?.allowSidebarData) : "",
    buildSystemPrompt(contact, { ...settings, aiSystemPrompt: prompt + imagePrompt }, opts?.auto, opts?.replyTo, opts?.count, true, opts?.outreachDecision, opts?.groupReplyDecision),
    opts?.replyTo?.id || "",
    buildUserPrompt(contact, sorted, opts?.auto, opts?.replyTo, undefined, {
      count: opts?.count, outreach: opts?.outreach, outreachDecision: opts?.outreachDecision,
      groupReplyDecision: opts?.groupReplyDecision, compact: settings.aiContextMode === "compact",
    }),
  ]);
}

export function unconfiguredProviderError(provider: AppSettings["aiProvider"]): string {
  if (provider === "openai") return "未配置 OpenAI API Key";
  if (provider === "groq") return "未配置 Groq API Key";
  if (provider === "gemini") return "未配置 Gemini API Key";
  if (provider === "vertex") return "未配置 Vertex AI 凭据";
  if (provider === "openrouter") return "未配置 OpenRouter API Key";
  return "未配置 AI";
}

export type ReplyImageAssetMeta = { id: string; title: string; category: string; caption?: string };

/** Load Playbook-linked local image asset metadata for Baileys auto-reply selection. */
export async function loadReplyImageAssets(
  enabled: boolean,
  assetIds?: string[]
): Promise<ReplyImageAssetMeta[]> {
  if (!enabled || !assetIds?.length) return [];
  try {
    const { listLibraryImages } = await import("./imageLibrary.ts");
    const ids = new Set(assetIds);
    return (await listLibraryImages(true))
      .filter((image) => ids.has(image.id))
      .slice(0, 100)
      .map((image) => ({
        id: image.id,
        title: ingestString(image.title, 160),
        category: ingestString(image.category, 60),
        ...(image.caption?.trim() ? { caption: ingestString(image.caption, 500) } : {}),
      }));
  } catch {
    return [];
  }
}
