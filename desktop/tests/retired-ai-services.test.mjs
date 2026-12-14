import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const result = buildSync({ stdin: { contents: `
export { normalizeLoadedSettings } from './src/store/settingsDefaults';
export { getOpenAiCompatibleConfig, hasAiCredentials } from './src/lib/aiProviders';
export { generateSuggestions } from './src/lib/aiSuggest';
export { listProviderModels } from './src/lib/listModels';
export { resolveTranslationConfig } from './src/lib/translationConfig';
export { resolveTranscriptionConfig } from './src/lib/transcriptionConfig';
export { isChatModel } from './src/lib/modelCapabilities';
export { isRetiredAiEndpoint } from './src/lib/retiredAiServices';
`, resolveDir: root }, bundle: true, platform: 'node', format: 'esm', alias: { '@': root + 'src' }, write: false });
const api = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

test('old providers and restored credentials are disabled without selecting another paid service', () => {
  for (const aiProvider of ['deepseek', 'qwen', 'zhipu']) {
    const settings = api.normalizeLoadedSettings({ aiProvider, aiReplyMode: 'auto', aiAutoFollowUpEnabled: true,
      deepseekKey: 'old-key', qwenKey: 'old-key', zhipuKey: 'old-key', translationProvider: aiProvider, translationApiKey: 'old-key' });
    assert.equal(settings.aiProvider, 'mock');
    assert.equal(settings.aiReplyMode, 'semi');
    assert.equal(settings.aiAutoReplyPaused, true);
    assert.equal(settings.aiAutoFollowUpEnabled, false);
    assert.equal(settings.translationProvider, 'mock');
    assert.equal(settings.translationApiKey, '');
    for (const key of ['deepseekKey', 'qwenKey', 'zhipuKey']) assert.equal(Object.hasOwn(settings, key), false);
    assert.equal(api.getOpenAiCompatibleConfig({ aiProvider }), null);
  }
});

test('old custom endpoints are rejected in chat, translation and transcription including subdomains', () => {
  for (const host of ['api.deepseek.com', 'dashscope.aliyuncs.com', 'open.bigmodel.cn', 'api.moonshot.cn', 'api.siliconflow.cn', 'sub.api.deepseek.com', 'API.DEEPSEEK.COM.', 'other.cn']) {
    const endpoint = `https://${host}/v1`;
    assert.equal(api.getOpenAiCompatibleConfig({ aiProvider: 'custom', customAiBaseUrl: endpoint, customAiKey: 'key', customAiModel: 'model' }), null);
    assert.equal(api.resolveTranslationConfig({ translationProvider: 'custom', translationBaseUrl: endpoint, translationApiKey: 'key' }).provider, 'mock');
    assert.equal(api.resolveTranscriptionConfig({ transcriptionProvider: 'custom', transcriptionBaseUrl: endpoint, transcriptionApiKey: 'key' }).provider, 'none');
    const settings = api.normalizeLoadedSettings({ aiProvider: 'custom', customAiBaseUrl: endpoint, customAiKey: 'key', customAiModel: 'model' });
    assert.equal(settings.customAiBaseUrl, '');
    assert.equal(settings.customAiKey, '');
    assert.equal(settings.aiProvider, 'mock');
  }
});

test('retired models are unavailable through model aggregators while other providers and Muse remain usable', () => {
  for (const aiModel of ['deepseek-ai/DeepSeek-V3', 'qwen/qwen3-32b', 'z-ai/glm-4.5', 'moonshotai/kimi-k2']) {
    assert.equal(api.isChatModel(aiModel), false);
    assert.equal(api.getOpenAiCompatibleConfig({ aiProvider: 'openrouter', aiModel, openrouterKey: 'key' }), null);
  }
  assert.equal(api.isChatModel('openai/gpt-4o-mini'), true);
  assert.equal(api.getOpenAiCompatibleConfig({ aiProvider: 'openai', openaiKey: 'key' }).apiKey, 'key');
  assert.equal(api.isRetiredAiEndpoint('https://deepseek.com.example.org'), false);
  assert.equal(api.resolveTranslationConfig({ aiProvider: 'openai', openaiKey: 'key', customAiBaseUrl: 'https://api.deepseek.com/v1' }).provider, 'openai');
  assert.equal(api.normalizeLoadedSettings({ aiProvider: 'muse', aiModel: 'deepseek-chat' }).aiProvider, 'muse');
});

test('local Qwen survives settings reload, discovery and inference through either local provider', async t => {
  const model = 'qwen2.5:7b';
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/api/tags')) {
      return Response.json({ models: [{ name: model }, { name: 'qwen3.5:397b-cloud' }] });
    }
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    assert.equal(JSON.parse(options.body).model, model);
    const content = '[{"text":"可以。","tone":"自然"}]';
    if (url.endsWith('/api/chat')) {
      assert.equal(JSON.parse(options.body).format.maxItems, 1);
      return Response.json({ message: { content } });
    }
    assert.match(url, /^http:\/\/localhost:8080\/v1\/chat\/completions$/);
    return Response.json({ choices: [{ message: { content } }] });
  });
  for (const config of [
    { aiProvider: 'ollama', aiModel: model },
    { aiProvider: 'custom', customAiBaseUrl: 'http://localhost:8080/v1', customAiKey: 'fixture', customAiModel: model },
  ]) {
    const settings = api.normalizeLoadedSettings(config);
    assert.equal(settings.aiProvider, config.aiProvider);
    assert.equal(api.hasAiCredentials(settings), true);
    assert.deepEqual((await api.listProviderModels(settings.aiProvider, settings)).map(item => item.id), [model]);
    const result = await api.generateSuggestions(undefined, [], settings, { count: 1 });
    assert.equal(result.source, settings.aiProvider);
    assert.deepEqual(result.suggestions.map(item => item.text), ['可以。']);
  }
  assert.equal(fetchMock.mock.callCount(), 4);
});

test('cloud models still cannot use the local exception', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected network call'); });
  for (const config of [
    { aiProvider: 'ollama', aiModel: 'qwen3.5:397b-cloud', ollamaUrl: 'http://127.0.0.1:11434' },
    { aiProvider: 'ollama', aiModel: 'qwen3:8b', ollamaUrl: 'https://localhost.example.com' },
    { aiProvider: 'custom', customAiModel: 'qwen3:8b', customAiBaseUrl: 'https://127.0.0.1@example.com/v1', customAiKey: 'fixture' },
    { aiProvider: 'openrouter', aiModel: 'qwen/qwen3-32b', ollamaUrl: 'http://127.0.0.1:11434', openrouterKey: 'fixture' },
  ]) {
    assert.equal(api.hasAiCredentials(config), false);
    assert.equal(api.normalizeLoadedSettings(config).aiProvider, 'mock');
    assert.equal((await api.generateSuggestions(undefined, [], config, { count: 1 })).fallback, true);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('independent AI services apply the local exception to their own endpoint', () => {
  const config = {
    aiProvider: 'openai',
    translationProvider: 'ollama', translationModel: 'qwen2.5:7b',
    transcriptionProvider: 'custom', transcriptionModel: 'qwen3-asr', transcriptionBaseUrl: 'http://127.0.0.1:8080/v1',
  };
  const settings = api.normalizeLoadedSettings(config);
  assert.equal(settings.translationModel, config.translationModel);
  assert.equal(settings.transcriptionModel, config.transcriptionModel);
  assert.equal(api.resolveTranslationConfig({ aiProvider: 'ollama', aiModel: config.translationModel }).model, config.translationModel);
  assert.equal(api.resolveTranslationConfig({ ...config, translationBaseUrl: 'https://example.com' }).provider, 'mock');
  assert.equal(api.resolveTranscriptionConfig({ ...config, transcriptionBaseUrl: 'https://example.com' }).provider, 'none');
});

test('Android repositories contain only official endpoints', async () => {
  const settings = await readFile(new URL('../../android/settings.gradle.kts', import.meta.url), 'utf8');
  assert.doesNotMatch(settings, /aliyun|taobao|npmmirror/i);
  assert.match(settings, /google\(\)/);
  assert.match(settings, /mavenCentral\(\)/);
  assert.match(settings, /gradlePluginPortal\(\)/);
});
