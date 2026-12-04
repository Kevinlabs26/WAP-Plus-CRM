import assert from 'node:assert/strict';
import test from 'node:test';
import { generateSuggestions } from '../src/lib/aiSuggest.ts';
import { groqKeys } from '../src/lib/groq.ts';
import { listProviderModels } from '../src/lib/listModels.ts';

const primary = 'openai/gpt-oss-120b';
const alternate = 'openai/gpt-oss-20b';
const retired = 'llama-3.3-70b-versatile';
const qwen = 'qwen/qwen3.8-27b';
const settings = (groqKey, aiModel = '') => ({ aiProvider: 'groq', aiModel, groqKey, aiSystemPrompt: 'Réponds en français.' });
const catalog = (...ids) => Response.json({ data: ids.map(id => typeof id === 'string' ? { id, active: true } : id) });
const completed = () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '[{"text":"Bien reçu.","tone":"naturel"}]' } }] });
const failure = (status, message, headers) => Response.json({ error: { message } }, { status, headers });

test('Groq reads its catalog with a usable key and filters cloud Qwen and non-chat models', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/models');
    assert.equal(init.redirect, 'error');
    requests.push(init.headers.Authorization);
    if (requests.length === 1) return failure(401, 'Invalid key');
    return catalog(qwen, 'whisper-large-v3-turbo', 'openai/gpt-oss-safeguard-20b', { id: retired, active: false }, primary, null);
  });
  assert.deepEqual((await listProviderModels('groq', settings('stale-key\nworking-key'))).map(option => option.id), [primary]);
  assert.deepEqual(requests, ['Bearer stale-key', 'Bearer working-key']);
  const blocked = await generateSuggestions(undefined, [], settings('working-key', qwen), { count: 1 });
  assert.equal(blocked.fallback, true);
  assert.equal(requests.length, 2);
});

test('Groq reply recovers from model 404 and reuses its catalog and working model', async t => {
  let reads = 0;
  const submitted = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer recovery-key');
    if (url.endsWith('/models')) {
      assert.equal(init.body, undefined);
      reads++;
      return catalog(retired, primary, alternate, qwen);
    }
    const body = JSON.parse(init.body);
    assert.match(body.messages[0].content, /Réponds en français\./);
    submitted.push(body.model);
    if (body.model === retired) return failure(404, 'Model does not exist or access is missing');
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.include_reasoning, false);
    return completed();
  });
  for (let time = 0; time < 2; time++) {
    const result = await generateSuggestions(undefined, [], settings('recovery-key', retired), { count: 1 });
    assert.equal(result.source, 'groq');
    assert.equal(result.suggestions[0].text, 'Bien reçu.');
  }
  assert.deepEqual(submitted, [retired, primary, primary]);
  assert.equal(reads, 1);
});

test('Groq rotates distinct credentials and falls back to GPT-OSS 20B when 120B is absent', async t => {
  const submitted = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/models')) return catalog(alternate, qwen);
    assert.equal(JSON.parse(init.body).model, alternate);
    submitted.push(init.headers.Authorization);
    return completed();
  });
  const rawKeys = 'first, second\r\nthird\nfirst';
  assert.deepEqual(groqKeys(rawKeys), ['first', 'second', 'third']);
  assert.equal(groqKeys(Array.from({ length: 100 }, (_, index) => `key-${index}`).join('\n')).length, 100);
  for (let time = 0; time < 4; time++) {
    const result = await generateSuggestions(undefined, [], settings(rawKeys), { count: 1 });
    assert.equal(result.source, 'groq');
  }
  assert.deepEqual(new Set(submitted.slice(0, 3)), new Set(['Bearer first', 'Bearer second', 'Bearer third']));
  assert.equal(submitted[3], submitted[0]);
});

test('Groq respects Retry-After before sending another request through the key pool', async t => {
  let now = Date.now();
  let calls = 0;
  const submitted = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    if (url.endsWith('/models')) return catalog(primary);
    submitted.push(init.headers.Authorization);
    return submitted.length === 1 ? failure(429, 'Rate limit', { 'Retry-After': '2' }) : completed();
  });
  const options = settings('limited-first\nlimited-second');
  for (let time = 0; time < 2; time++) {
    const result = await generateSuggestions(undefined, [], options, { count: 1 });
    assert.match(result.error, /429/);
    assert.equal(result.retryable, true);
    assert.equal(calls, 2);
  }
  now += 2100;
  const result = await generateSuggestions(undefined, [], options, { count: 1 });
  assert.equal(result.source, 'groq');
  assert.equal(submitted.length, 2);
  // A cooldown check does not consume the next credential.
  assert.notEqual(submitted[0], submitted[1]);
});
