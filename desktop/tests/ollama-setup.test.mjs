import assert from 'node:assert/strict';
import test from 'node:test';
import { mockIPC } from '@tauri-apps/api/mocks';
import { installAbortSignalAny } from '../src/lib/abortable.ts';
import { listInstalledOllamaModels, ollamaModelFit, pullOllamaModel } from '../src/lib/ollamaSetup.ts';
import { generateSuggestions } from '../src/lib/aiSuggest.ts';

const RECOMMENDED_OLLAMA_MODEL = 'qwen2.5:7b';
const url = 'http://127.0.0.1:11434';
const installed = () => Response.json({ models: [{ name: RECOMMENDED_OLLAMA_MODEL }] });

test('older WebKit can combine Ollama cancellation with its request timeout', async t => {
  const native = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  t.after(() => Object.defineProperty(AbortSignal, 'any', native));
  delete AbortSignal.any;
  installAbortSignalAny();

  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    const reason = new Error('Cancel Ollama setup');
    controller.abort(reason);
    assert.equal(signal.reason, reason);
    assert.equal(AbortSignal.any([controller.signal, new AbortController().signal]).reason, reason);
    signal.throwIfAborted();
  });
  await assert.rejects(listInstalledOllamaModels(controller.signal), /Cancel Ollama setup/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('download advice checks disk, detects low memory and keeps installed models independent of free disk', () => {
  const id = 'qwen3.5:9b-q4_K_M';
  const report = { hardware: { freeDiskBytes: 6_000_000_000 }, models: [{ id, fit: 'cpu', diskBytesNeeded: 10_000_000_000 }] };
  assert.equal(ollamaModelFit(report, id, false), 'disk');
  assert.equal(ollamaModelFit(report, id, true), 'cpu');
  report.hardware.freeDiskBytes = 20_000_000_000;
  assert.equal(ollamaModelFit(report, id, false), 'cpu');
  report.models[0].fit = 'memory';
  assert.equal(ollamaModelFit(report, id, false), 'memory');
  assert.equal(ollamaModelFit(null, id, false), 'unknown');
});

test('a curated reasoning model preserves the single-item schema and uses a bounded reply context', async t => {
  let body;
  t.mock.method(globalThis, 'fetch', async (_endpoint, init) => {
    body = JSON.parse(init.body);
    return Response.json({ message: { content: '[{"text":"Bien reçu.","tone":"naturel"}]' } });
  });
  const result = await generateSuggestions(undefined, [], {
    aiProvider: 'ollama', aiModel: 'qwen3.5:9b-q4_K_M', ollamaUrl: url,
  }, { count: 1 });
  assert.equal(body.think, false);
  assert.equal(body.keep_alive, '30s');
  assert.equal(body.options.num_ctx, 8192);
  assert.equal(body.format.maxItems, 1);
  assert.equal(result.suggestions[0]?.text, 'Bien reçu.');
});

test('a local reply keeps the full recent chat, selected quote and business rules in the shorter prompt', async t => {
  const businessRule = 'Only confirm the booking after receiving the signed form.';
  const contactRule = 'Refer to the client as Camille.';
  const contact = { name: 'Camille', notes: 'Asked for two places on Monday.', aiChatInstructions: contactRule };
  const message = (id, body, extra) => ({
    id: String(id), chatId: 'chat', direction: 'in', body,
    sentAt: new Date(Date.UTC(2026, 10, 30, 9, id)).toISOString(), ...extra,
  });
  const selected = message(0, 'Can I confirm this booking now?', {
    quoted: { id: 'older', fromMe: true, body: 'Booking reference FR-204.' },
  });
  const recent = Array.from({ length: 42 }, (_, i) => message(i + 1, `Conversation message ${i + 1}.`));
  let payload;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    payload = JSON.parse(init.body);
    return Response.json({ message: { content: '[{"text":"Camille, please send the signed form first.","tone":"friendly"}]' } });
  });
  const settings = { aiProvider: 'ollama', aiModel: RECOMMENDED_OLLAMA_MODEL, ollamaUrl: url, aiSystemPrompt: businessRule };
  const result = await generateSuggestions(contact, [selected, ...recent], settings, { replyTo: selected });
  assert.equal(result.fallback, false);
  const [system, user] = payload.messages.map(message => message.content);
  assert.ok(system.includes(businessRule));
  assert.ok(system.includes(contactRule));
  assert.match(system, /check every reply against the user profile/);
  assert.match(system, /every qualifier/);
  assert.match(user, /Notes: Asked for two places on Monday\./);
  assert.doesNotMatch(user, /^Company:/m);
  assert.doesNotMatch(user, /Earlier voice examples/);
  assert.ok(recent.slice(-40).every(message => user.includes(message.body)));
  assert.ok(user.includes(selected.body));
  assert.ok(user.includes(selected.quoted.body));
  assert.match(user, /including exact identifiers when needed/);
  assert.match(user, /Write as Me to the other person/);
  assert.doesNotMatch(user, /"Customer"|to the customer/);
  assert.equal(payload.format.maxItems, 1);
});

test('local Ollama context overflow removes the oldest history and preserves the reply target and latest chat', async t => {
  const rule = 'Je réponds au nom des inscriptions. Demandez le formulaire signé avant de confirmer.';
  const message = (id, body, quoted) => ({
    id: String(id), chatId: 'chat', direction: 'in', body, quoted,
    sentAt: new Date(Date.UTC(2026, 10, 30, 9, id)).toISOString(),
  });
  const old = message(1, 'An old optional conversation. '.repeat(25));
  const quote = message(2, 'Dossier FR-204.');
  const selected = message(3, 'Can you confirm without the form?', { id: quote.id, body: quote.body });
  const latest = message(4, 'My follow-up is about the invoice.');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    requests.push(JSON.parse(body));
    if (requests.length === 1) return Response.json({
      error: 'request (8191 tokens) exceeds the available context size (4096 tokens), try increasing it',
    }, { status: 400 });
    return Response.json({ message: { content: '[{"text":"Merci de nous envoyer le formulaire signé.","tone":"neutre"}]' } });
  });
  const result = await generateSuggestions(undefined, [old, quote, selected, latest], {
    aiProvider: 'ollama', aiModel: RECOMMENDED_OLLAMA_MODEL, ollamaUrl: url, aiSystemPrompt: rule,
  }, { replyTo: selected });
  assert.equal(result.fallback, false);
  assert.equal(requests.length, 2);
  const [before, after] = requests;
  assert.ok(before.messages[1].content.includes(old.body.trim()));
  assert.doesNotMatch(after.messages[1].content, /An old optional conversation/);
  assert.equal(after.messages[0].content, before.messages[0].content);
  assert.ok(after.messages[0].content.includes(rule));
  for (const protectedText of [quote.body, selected.body, latest.body]) {
    assert.ok(after.messages[1].content.includes(protectedText));
  }
  assert.equal(after.truncate, false);
  assert.equal(after.shift, false);
  assert.equal(after.model, before.model);
  assert.deepEqual(after.options, before.options);
  assert.deepEqual(after.format, before.format);
});

test('local Ollama budgets long Chinese history before the first request', async t => {
  const rule = '只在收到签字表后确认名额。';
  const older = Array.from({ length: 8 }, (_, i) => ({
    id: `old-${i}`, direction: 'in', body: `早期记录 ${i}。 ${'客户希望核对合同、付款以及相关业务资料。'.repeat(90)}`,
    sentAt: new Date(Date.UTC(2026, 10, 30, 9, i)).toISOString(),
  }));
  const last = {
    id: 'last', direction: 'in', body: '请告诉我下一步怎么做？', sentAt: '2026-11-30T10:00:00Z',
    quoted: { id: 'reference', fromMe: true, body: '请核对 FR-204。' },
  };
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const [system, user] = JSON.parse(body).messages;
    assert.ok(system.content.includes(rule));
    assert.doesNotMatch(user.content, /早期记录 3/);
    assert.ok(user.content.includes('早期记录 7'));
    assert.ok(user.content.includes(last.body));
    assert.ok(user.content.includes(last.quoted.body));
    return Response.json({ message: { content: '[{"text":"请先提交签字表。","tone":"自然"}]' } });
  });
  const result = await generateSuggestions(undefined, [...older, last], {
    aiProvider: 'ollama', aiModel: RECOMMENDED_OLLAMA_MODEL, ollamaUrl: url, aiSystemPrompt: rule,
  }, { count: 1 });
  assert.equal(result.fallback, false);
  assert.equal(fetch.mock.callCount(), 1);
});

test('Qwen 2.5 expands the local window for long profiles and preserves recent messages and the selected quote', async t => {
  const selected = {
    id: 'selected', direction: 'in', body: 'On se retrouve à la bibliothèque à 15 h ?',
    quoted: { id: 'reference', fromMe: true, body: '周六原来约在咖啡馆。' }, sentAt: '2026-11-30T10:00:00Z',
  };
  const latest = { id: 'latest', direction: 'in', body: 'Rendez-vous devant l’entrée principale.', sentAt: '2026-11-30T10:05:00Z' };
  let payload;
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    payload = JSON.parse(body);
    return Response.json({ message: { content: '[{"text":"Je vérifie et je te redis.","tone":"naturel"}]' } });
  });
  const rule = '我没有确认之前不要答应邀约。';
  for (const [length, window] of [[0, undefined], [5000, 8192], [10000, 16384], [20000, 32768]]) {
    const profile = rule.padEnd(rule.length + length, '日常聊天用我的语气自然回应。');
    const result = await generateSuggestions(undefined, [selected, latest], {
      aiProvider: 'ollama', aiModel: RECOMMENDED_OLLAMA_MODEL, ollamaUrl: url, aiSystemPrompt: profile,
    }, { replyTo: selected });
    assert.equal(result.fallback, false);
    assert.equal(payload.options.num_ctx, window);
    assert.ok(payload.messages[0].content.includes(profile));
    for (const expected of [selected.body, selected.quoted.body, latest.body]) {
      assert.ok(payload.messages[1].content.includes(expected));
    }
    assert.equal(payload.truncate, false);
  }
  assert.equal(fetch.mock.callCount(), 4);
});

test('local Ollama reports when mandatory context alone cannot fit', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({
      error: 'the prompt is longer than the context length currently available to the model; shorten the prompt',
    }, { status: 400 });
  });
  const result = await generateSuggestions(undefined, [], {
    aiProvider: 'ollama', aiModel: RECOMMENDED_OLLAMA_MODEL, ollamaUrl: url, aiSystemPrompt: 'Follow this business rule.',
  }, { count: 1 });
  assert.equal(result.fallback, true);
  assert.match(result.error, /上下文不足/);
  assert.equal(requests, 1);
});

test('detects a downloaded model without treating an Ollama cloud alias as local', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    assert.equal(endpoint, `${url}/api/tags`);
    assert.equal(init.redirect, 'error');
    return Response.json({ models: [{ name: RECOMMENDED_OLLAMA_MODEL, remote_model: 'qwen-cloud' }] });
  });
  assert.deepEqual(await listInstalledOllamaModels(), []);
  fetchMock.mock.mockImplementation(async () => installed());
  assert.deepEqual(await listInstalledOllamaModels(), [RECOMMENDED_OLLAMA_MODEL]);
});

test('pull reports weight progress across stream fragments and verifies installation', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    if (endpoint === `${url}/api/tags`) return installed();
    assert.equal(endpoint, `${url}/api/pull`);
    assert.deepEqual(JSON.parse(init.body), { model: RECOMMENDED_OLLAMA_MODEL, stream: true });
    const chunks = [
      '{"status":"pulling","total":4000000000,"comp',
      'leted":1000000000}\r\n{"status":"pulling","total":45,"completed":45}\n',
      '{"status":"pulling","total":4000000000,"completed":4000000000}\n{"status":"success"}',
    ];
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }));
  });
  const progress = [];
  await pullOllamaModel(RECOMMENDED_OLLAMA_MODEL, new AbortController().signal, value => progress.push(value));
  assert.deepEqual(progress, [25, 100]);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('interrupted downloads cannot report success or enable a missing model', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{"status":"pulling"}\n'));
  await assert.rejects(pullOllamaModel(RECOMMENDED_OLLAMA_MODEL, new AbortController().signal, () => {}), /did not finish/);
  fetchMock.mock.mockImplementation(async () => new Response('{"error":"disk full"}\n'));
  await assert.rejects(pullOllamaModel(RECOMMENDED_OLLAMA_MODEL, new AbortController().signal, () => {}), /disk full/);
  const cancelled = AbortSignal.abort();
  await assert.rejects(pullOllamaModel(RECOMMENDED_OLLAMA_MODEL, cancelled, () => {}), { name: 'AbortError' });
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('desktop setup receives progress through Tauri and waits for the final event', async t => {
  const originalWindow = globalThis.window;
  globalThis.window = { crypto };
  t.after(() => { globalThis.window = originalWindow; });
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('Desktop Ollama must use native transport'); });
  const routes = [];
  mockIPC((command, args) => {
    assert.equal(command, 'ollama_local_request');
    routes.push(args.route);
    if (args.route === '/api/tags') return { status: 200, body: JSON.stringify({ models: [{ name: RECOMMENDED_OLLAMA_MODEL }] }) };
    assert.equal(args.route, '/api/pull');
    const send = (message, index) => window.__TAURI_INTERNALS__.runCallback(args.onEvent.id, { message, index });
    send({ kind: 'started' }, 0);
    setImmediate(() => {
      const data = '{"total":4000000000,"completed":2000000000}\n{"status":"success"}\n';
      send({ kind: 'data', bytes: Array.from(new TextEncoder().encode(data)) }, 1);
      send({ kind: 'finished' }, 2);
    });
    return { status: 200, body: '' };
  });
  const progress = [];
  await pullOllamaModel(RECOMMENDED_OLLAMA_MODEL, new AbortController().signal, value => progress.push(value));
  assert.deepEqual(progress, [50]);
  assert.deepEqual(routes, ['/api/pull', '/api/tags']);
});
