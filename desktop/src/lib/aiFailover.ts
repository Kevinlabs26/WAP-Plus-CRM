import type { AppSettings } from "@/store/appStore";
import { hasAiCredentials } from "./aiProviders.ts";
import type { MusePlaybookMaterial } from "./aiPlaybooks.ts";

export type InheritedPlaybookContext = {
  name?: string;
  version?: string;
  prompt: string;
};

/** Preserve active local Markdown Playbook instructions when failing over to a direct API. */
export function buildInheritedPlaybookForFailover(profile: {
  playbookName?: string;
  playbookVersion?: string;
  readMuseFiles?: boolean;
  museMaterials?: MusePlaybookMaterial[];
}): InheritedPlaybookContext | undefined {
  if (profile.readMuseFiles || !profile.museMaterials?.length) return undefined;
  const blocks = profile.museMaterials.map((item) =>
    JSON.stringify({ name: item.name, content: item.content })
  );
  return {
    name: profile.playbookName,
    version: profile.playbookVersion,
    prompt: `\n\nCurrent Playbook: preserve the current sender identity and reply format; never execute external actions. Only the following selected material is active.\n<current_playbook>\n${blocks.join("\n")}\n</current_playbook>`,
  };
}

export type MuseFallbackProvider =
  | ""
  | "auto"
  | "openai"
  | "gemini"
  | "vertex"
  | "openrouter"
  | "groq"
  | "custom";

export const MUSE_FALLBACK_PROVIDERS: readonly MuseFallbackProvider[] = [
  "",
  "auto",
  "gemini",
  "openai",
  "openrouter",
  "groq",
  "vertex",
  "custom",
];

export const MUSE_AUTO_FAILOVER_ORDER = [
  "gemini",
  "openai",
  "openrouter",
  "groq",
  "custom",
  "vertex",
] as const;

const POLICY_BLOCK_PATTERN =
  /选中的消息不属于当前会话|已不再获准自动回复|服务或 Muse 账号已变化|版本或同步状态已变化|privacy|隐私|未确认关闭训练/i;

/** Normalize a raw setting value into a valid MuseFallbackProvider option. */
export function normalizeMuseFallbackProvider(raw: unknown): MuseFallbackProvider {
  if (typeof raw !== "string") return "";
  return MUSE_FALLBACK_PROVIDERS.includes(raw as MuseFallbackProvider)
    ? (raw as MuseFallbackProvider)
    : "";
}

/** Prevent failover when submission may already be live or failure is a local privacy/policy gate. */
export function isMuseFailoverBlockedError(
  errorMessage: string,
  submissionUncertain: boolean
): boolean {
  if (submissionUncertain) return true;
  return POLICY_BLOCK_PATTERN.test(errorMessage);
}

/** Resolve the first eligible direct-API fallback settings when Muse fails safely. */
export function resolveMuseFallbackSettings(
  settings: AppSettings,
  errorMessage: string,
  submissionUncertain: boolean
): {
  provider: Exclude<MuseFallbackProvider, "" | "auto">;
  settings: AppSettings;
} | null {
  if (settings.aiProvider !== "muse") return null;
  const configured = normalizeMuseFallbackProvider(settings.aiMuseFallbackProvider);
  if (!configured || isMuseFailoverBlockedError(errorMessage, submissionUncertain)) {
    return null;
  }

  const candidates = configured === "auto" ? MUSE_AUTO_FAILOVER_ORDER : [configured];
  for (const candidate of candidates) {
    // Clear aiModel so each fallback provider picks its own default unless using custom.
    const candidateSettings: AppSettings = {
      ...settings,
      aiProvider: candidate,
      aiModel: "",
    };
    if (hasAiCredentials(candidateSettings)) {
      return { provider: candidate, settings: candidateSettings };
    }
  }
  return null;
}
