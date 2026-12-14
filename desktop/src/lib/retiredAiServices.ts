import type { SettingsShape } from "@/store/settingsDefaults";

// Keep only migration/rejection identifiers so saved custom presets cannot reconnect.
const RETIRED_HOSTS = ["deepseek.com", "aliyuncs.com", "bigmodel.cn", "moonshot.cn", "siliconflow.cn"];
export const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434";

export function isLocalAiEndpoint(raw: unknown): boolean {
  try {
    const url = new URL(String(raw));
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch { return false; }
}

export function aiRedirectMode(endpoint: unknown): RequestRedirect {
  return isLocalAiEndpoint(endpoint) ? "error" : "follow";
}

export function aiModelEndpoint(settings: Partial<SettingsShape>, provider = settings.aiProvider) {
  if (provider === "ollama") return settings.ollamaUrl || OLLAMA_DEFAULT_URL;
  if (provider === "custom") return settings.customAiBaseUrl;
}

export function isRetiredAiEndpoint(raw: unknown): boolean {
  try {
    const host = new URL(String(raw)).hostname.toLowerCase().replace(/\.$/, "");
    return host.endsWith(".cn") || RETIRED_HOSTS.some(domain => host === domain || host.endsWith(`.${domain}`));
  } catch { return false; }
}
export function isBlockedAiModel(raw: unknown, endpoint?: unknown): boolean {
  const model = String(raw || "").trim();
  const retired = /(?:^|\/)(?:deepseek|qwen|qwq|glm|chatglm|moonshot|kimi)(?:\d|[-/_.:]|$)/i.test(model);
  // Ollama can route cloud-tagged models through its local API.
  return retired && (!isLocalAiEndpoint(endpoint) || /[:@-]cloud$/i.test(model));
}

export function stripRetiredAiSettings(settings: Partial<SettingsShape>): void {
  for (const key of ["deepseekKey", "qwenKey", "zhipuKey"]) delete (settings as Record<string, unknown>)[key];
  const customRemoved = isRetiredAiEndpoint(settings.customAiBaseUrl) || isBlockedAiModel(settings.customAiModel, settings.customAiBaseUrl);
  const ollamaRemoved = isRetiredAiEndpoint(settings.ollamaUrl);
  if (settings.aiProvider && (!["mock", "openai", "groq", "openrouter", "gemini", "vertex", "muse", "ollama", "custom"].includes(settings.aiProvider)
      || settings.aiProvider === "custom" && customRemoved || settings.aiProvider === "ollama" && ollamaRemoved
      || settings.aiProvider !== "muse" && settings.aiProvider !== "custom" && isBlockedAiModel(settings.aiModel, aiModelEndpoint(settings)))) {
    settings.aiProvider = "mock";
    settings.aiModel = "";
    settings.aiReplyMode = "semi";
    settings.aiAutoReplyPaused = true;
    settings.aiAutoFollowUpEnabled = false;
  }
  if (customRemoved) {
    settings.customAiBaseUrl = "";
    settings.customAiModel = "";
    settings.customAiKey = "";
  }
  if (ollamaRemoved) settings.ollamaUrl = OLLAMA_DEFAULT_URL;
  const translationEndpoint = settings.translationProvider === "ollama" ? settings.translationBaseUrl || OLLAMA_DEFAULT_URL
    : settings.translationProvider === "custom" ? settings.translationBaseUrl : undefined;
  if (isRetiredAiEndpoint(settings.translationBaseUrl) || isBlockedAiModel(settings.translationModel, translationEndpoint)
      || settings.translationProvider && !["mock", "openai", "groq", "openrouter", "gemini", "vertex", "ollama", "custom"].includes(settings.translationProvider)) {
    settings.translationProvider = "mock";
    settings.translationBaseUrl = "";
    settings.translationModel = "";
    settings.translationApiKey = "";
  }
  const transcriptionEndpoint = settings.transcriptionProvider === "custom" ? settings.transcriptionBaseUrl : undefined;
  if (isRetiredAiEndpoint(settings.transcriptionBaseUrl) || isBlockedAiModel(settings.transcriptionModel, transcriptionEndpoint)) {
    settings.transcriptionProvider = "none";
    settings.transcriptionBaseUrl = "";
    settings.transcriptionModel = "";
    settings.transcriptionApiKey = "";
  }
}
