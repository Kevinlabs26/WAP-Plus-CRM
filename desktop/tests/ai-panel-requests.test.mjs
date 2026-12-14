import { resolveAutoReplyScope } from "../src/lib/autoReplyScope.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { getSuggestionContextKey } from "../src/lib/aiSuggest.ts";
import { resolveAiReplyProfile } from "../src/lib/aiPromptScope.ts";
import { createSuggestionCache, isManualSuggestionContext, markManualSuggestionContext } from "../src/lib/aiSuggestionCache.ts";
import { resolveWaSendAccountId } from "../src/lib/accountConnection.ts";
import { formatAccountDisplay } from "../src/lib/accountLabels.ts";
import { resolveMyLang } from "../src/lib/translateDraft.ts";

const entry = fileURLToPath(new URL("../src/components/crm/CrmAiPanel.tsx", import.meta.url));
const source = await readFile(entry, "utf8");
// Render the real panel with only its external UI/store boundaries stubbed.
const exportsByModule = new Map([...source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)]
  .map(([, names, module]) => [module, names.split(",").map(name => name.trim()).filter(name => name && !name.startsWith("type "))]));
const built = await build({
  entryPoints: [entry], bundle: true, format: "esm", platform: "browser", write: false, jsx: "automatic",
  plugins: [{ name: "panel-boundaries", setup(b) {
    b.onResolve({ filter: /.*/ }, args => args.kind === "entry-point" ? undefined : ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: args.path === "react/jsx-runtime"
      ? "export const jsx = (type, props, key) => ({type, props, key}); export const jsxs = jsx; export const Fragment = 'fragment';"
      : args.path === "react"
        ? "export const {useEffect,useLayoutEffect,useMemo,useRef,useState} = globalThis.panelHooks;export const useSyncExternalStore=(_subscribe,getSnapshot)=>getSnapshot();"
        : (exportsByModule.get(args.path) || []).map(name => `export const ${name} = globalThis.panelBindings[${JSON.stringify(name)}] || (() => null);`).join("\n") }));
  } }],
});

function harness() {
  const slots = []; let cursor = 0; let pending = []; let tree;
  const changed = (a, b) => !a || a.length !== b.length || a.some((item, i) => !Object.is(item, b[i]));
  const hooks = {
    useState(initial) {
      const i = cursor++;
      slots[i] ||= { value: typeof initial === "function" ? initial() : initial };
      return [slots[i].value, value => { slots[i].value = typeof value === "function" ? value(slots[i].value) : value; }];
    },
    useRef(initial) { const i = cursor++; return slots[i] ||= { current: initial }; },
    useMemo(fn, deps) {
      const i = cursor++;
      if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { value: fn(), deps };
      return slots[i].value;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!slots[i] || changed(slots[i].deps, deps)) {
        pending.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
      }
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const contacts = ["a", "b"].map(id => ({ id, name: id, accountId: id, phone: "12025550100", tags: [] }));
  const state = {
    contacts, chats: contacts.map(c => ({ id: c.id, contactId: c.id, accountId: c.id })),
    messagesByChatId: Object.fromEntries(contacts.map(c => [c.id, [{ id: c.id + "-in", chatId: c.id, accountId: c.id, direction: "in", body: "Hello", sentAt: "2026-01-01T00:00:00Z" }]])),
    selectedContactId: "a", selectedChatId: "a", selectedThreadAccount: null,
    crmPanelCollapsed: false, crmPanelTab: "customer", aiSuggestions: [], followUps: [],
    settings: { aiProvider: "custom", customAiModel: "one", waAccounts: [], aiAutoReplyManualChatIds: [], quickReplies: [], sendChannel: "android" },
    baileysUi: { labelsByAccountId: {} }, pushToast() {},
  };
  const runtime={byChat:{}};
  const requests = []; const timers = new Map(); let timerId = 0; let contextReads = 0;
  const delays = [];
  globalThis.window = { setTimeout(fn, delay) { delays.push(delay); timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } };
  const store = selector => selector(state); store.setState = patch => Object.assign(state, patch); store.getState=()=>state;
  globalThis.panelHooks = hooks;
  globalThis.panelBindings = {
    useAppStore: store, hasRealAiKey: () => true, useAutoReplyRuntime:selector=>selector(runtime),
    resolveWaSendAccountId, formatAccountDisplay, resolveMyLang, QuickReplyBrowser: "quick-browser", AiSuggestionCard: "suggestion-card", AiSuggestionReadingControl: "reading-control",
    CommonGroupsPanel: "common-groups",
    resolveAutoReplyScope, resolveAiReplyProfile, createSuggestionCache, isManualSuggestionContext,
    getSuggestionContextKey: (...args) => { contextReads++; return getSuggestionContextKey(...args); },
    generateSuggestions: (...args) => new Promise(resolve => requests.push({ args, resolve })),
    useI18n: () => ({ t: key => key }), getQuickReplyCategories: () => [], filterQuickReplies: () => [],
    filterMessagesForAccount: messages => messages, cn: () => "", isWaAccountConnected: () => false,
  };
  return { state, requests, delays, runtime, get contextReads() { return contextReads; },
    async mount() {
      const { CrmAiPanel } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}#${Math.random()}`);
      this.render = () => {
        for (let pass = 0; pass < 2; pass++) {
          cursor = 0; tree = CrmAiPanel(); const effects = pending; pending = []; effects.forEach(fn => fn());
        }
        return tree;
      };
      this.render();
    },
    fireTimers() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(fn => fn()); },
    refresh() {
      const find = node => {
        if (!node || typeof node !== "object") return;
        const children = [node.props?.children].flat(Infinity);
        if (node.props?.onClick && /crmPanel\.(generateReply|regenerate|generating)/.test(node.props?.["aria-label"] || "")) return node;
        for (const child of children) { const found = find(child); if (found) return found; }
      };
      const button = find(tree); assert.ok(button, "refresh button exists"); button.props.onClick();
    },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const reply = text => ({ source: "custom", suggestions: [{ id: text, text }] });

test("the customer panel shows common groups outside collapsible details", async () => {
  const h = harness();
  await h.mount();
  const nodes = (tree, insideDetails = false) => Array.isArray(tree)
    ? tree.flatMap(child => nodes(child, insideDetails))
    : tree?.props ? [{ node: tree, insideDetails }, ...nodes(tree.props.children, insideDetails || tree.type === "details")] : [];
  const groups = () => nodes(h.render()).filter(({ node }) => node.type === "common-groups");
  assert.equal(groups().length, 1);
  assert.equal(groups()[0].insideDetails, false);
  assert.equal(groups()[0].node.props.contact.id, "a");
  h.state.contacts[0] = { ...h.state.contacts[0], isGroup: true };
  assert.equal(groups().length, 0, "group conversations do not show common groups");
  h.unmount();
});

test('automatic mode starts compact, does no duplicate generation and expands when human attention is needed',async()=>{
 const h=harness();h.state.settings.aiReplyMode='auto';await h.mount();h.fireTimers();assert.equal(h.requests.length,0);
 const nodes=t=>Array.isArray(t)?t.flatMap(nodes):t?.props?[t,...nodes(t.props.children)]:[];
 const expanded=()=>nodes(h.render()).find(node=>node.props['aria-controls']==='crm-reply-suggestion').props['aria-expanded'];
 assert.equal(expanded(),false);assert.ok(!nodes(h.render()).some(node=>node.props.title==='autoReplyScope.chatHint'));
 h.runtime.byChat.a={phase:'human',inboundId:'a-in',accountId:'a',reason:'Needs attention'};assert.equal(expanded(),true);h.fireTimers();assert.equal(h.requests.length,0);
 h.refresh();assert.equal(h.requests.length,1);assert.equal(h.requests[0].args[3].count,1);
 h.requests[0].resolve(reply('Manual recovery'));await settle();assert.ok(nodes(h.render()).some(node=>node.type==='suggestion-card'));h.fireTimers();assert.equal(h.requests.length,1);h.unmount();
});

test('a stuck suggestion can be cancelled without refreshing the chat', async () => {
 const h=harness(); await h.mount(); h.refresh();
 const nodes=t=>Array.isArray(t)?t.flatMap(nodes):t?.props?[t,...nodes(t.props.children)]:[];
 const cancel=nodes(h.render()).find(node=>node.props['aria-label']==='common.cancel');
 assert.ok(cancel,'cancel button exists while generating'); cancel.props.onClick();
 assert.equal(h.requests[0].args[3].signal.aborted,true);
 h.render(); h.refresh(); assert.equal(h.requests.length,2); h.unmount();
});

test('edited original is inserted into the current composer only and stale editor callbacks cannot change another conversation',async()=>{
 const h=harness(),inserted=[];h.state.applyAiSuggestion=(...args)=>inserted.push(args);await h.mount(); h.refresh();h.requests[0].resolve(reply('Original'));await settle();
 const nodes=t=>Array.isArray(t)?t.flatMap(nodes):t?.props?[t,...nodes(t.props.children)]:[];
 const card=nodes(h.render()).find(node=>node.type==='suggestion-card');card.props.onInsert('replace','Edited original');assert.deepEqual(inserted,[['Edited original','replace']]);
 h.state.selectedChatId='b';card.props.onInsert('replace','Do not insert');assert.equal(inserted.length,1);h.unmount();
});

test('streaming additional suggestions keeps the first card mounted even when the provider regenerates candidate IDs',async()=>{
  const h=harness();await h.mount(); h.refresh();
  const nodes=tree=>Array.isArray(tree)?tree.flatMap(nodes):tree?.props?[tree,...nodes(tree.props.children)]:[];
  const progress=h.requests[0].args[3].onProgress;
  progress({source:'custom',suggestions:[{id:'chunk-1',text:'Bonjour !'}]});
  const first=nodes(h.render()).find(n=>n.type==='suggestion-card');assert.ok(first.key);
  const next={source:'custom',suggestions:[{id:'chunk-2',text:'Bonjour !'},{id:'chunk-3',text:'Bonsoir !'}]};
  progress(next);const cards=nodes(h.render()).filter(n=>n.type==='suggestion-card');
  assert.equal(cards[0].key,first.key,'translation state survives a new streaming candidate');assert.equal(cards.length,1,'only the first candidate is shown');
  h.requests[0].resolve(next);await settle();h.unmount();
});

test('expired visible suggestions cannot be inserted, expire without automatic API loops and allow explicit regeneration',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const h=harness(),inserted=[];h.state.applyAiSuggestion=(...args)=>inserted.push(args);await h.mount(); h.refresh();
  h.requests[0].resolve(reply('Good evening.'));await settle();
  const nodes=tree=>Array.isArray(tree)?tree.flatMap(nodes):tree?.props?[tree,...nodes(tree.props.children)]:[];
  const card=nodes(h.render()).find(n=>n.type==='suggestion-card');assert.ok(card);
  now+=5*60_000;card.props.onInsert('replace');assert.deepEqual(inserted,[]);assert.deepEqual(h.state.aiSuggestions,[]);
  h.render();h.fireTimers();assert.equal(h.requests.length,1,'expiration does not trigger paid background regeneration');
  h.refresh();assert.equal(h.requests.length,2);h.requests[1].resolve(reply('Fresh reply.'));await settle();h.render();
  now+=5*60_000;h.fireTimers();assert.deepEqual(h.state.aiSuggestions,[],'visible results expire without a click');
  h.unmount();
});

test("a single reading control updates all suggestions, remembers the target and also controls newly generated cards", async () => {
  const h=harness();h.state.settings.myLang='zh';await h.mount(); h.refresh();
  h.requests[0].resolve({source:'custom',suggestions:[{id:'1',text:'Bonjour !'},{id:'2',text:'Bonsoir !'},{id:'3',text:'Salut !'}]});await settle();
  const nodes=t=>Array.isArray(t)?t.flatMap(nodes):t?.props?[t,...nodes(t.props.children)]:[];
  const control=()=>nodes(h.render()).filter(n=>n.type==='reading-control');
  const cards=()=>nodes(h.render()).filter(n=>n.type==='suggestion-card');
  assert.equal(control().length,1);assert.equal(control()[0].props.targetLanguage,'zh');assert.deepEqual(cards().map(n=>n.props.language),['']);
  control()[0].props.onChange('zh');assert.deepEqual(cards().map(n=>n.props.language),['zh']);
  control()[0].props.onChange('');assert.equal(control()[0].props.targetLanguage,'zh');assert.deepEqual(cards().map(n=>n.props.language),['']);
  control()[0].props.onChange('de');assert.equal(control()[0].props.targetLanguage,'de');assert.deepEqual(cards().map(n=>n.props.language),['de']);
  h.state.aiSuggestions=[{id:'new',text:'Nouvelle réponse.'}];assert.equal(cards()[0].props.language,'de');
  assert.deepEqual(h.state.settings.myLang,'zh','reading controls do not change translation or sending settings');h.unmount();
});

test("suggestion reading inserts only the generated original and rejects stale chat, account or refreshed cards", async () => {
  const h=harness(),inserted=[];h.state.applyAiSuggestion=(...args)=>inserted.push(args);
  await h.mount(); h.refresh();h.requests[0].resolve(reply('Bonjour !'));await settle();
  const nodes=t=>Array.isArray(t)?t.flatMap(nodes):t?.props?[t,...nodes(t.props.children)]:[];
  const card=nodes(h.render()).find(n=>n.type==='suggestion-card').props;
  assert.equal(card.text,'Bonjour !');assert.strictEqual(card.settings,h.state.settings);
  card.onInsert('replace');card.onInsert('append');assert.deepEqual(inserted,[['Bonjour !','replace'],['Bonjour !','append']]);
  h.state.selectedChatId='b';card.onInsert('replace');assert.equal(inserted.length,2);
  h.state.selectedChatId='a';h.state.selectedThreadAccount={chatId:'a',accountId:'b'};card.onInsert('append');assert.equal(inserted.length,2);
  h.state.selectedThreadAccount=null;h.state.settings={...h.state.settings,aiTimeZone:'Asia/Tokyo'};card.onInsert('replace');assert.equal(inserted.length,2,'timezone changes reject old callbacks before React rerenders');
  h.state.selectedThreadAccount=null;h.state.aiSuggestions=[];card.onInsert('replace');assert.equal(inserted.length,2);
  h.unmount();
});

test("main quick replies show the selected thread account and reject insertion after changing chats", async () => {
 const h=harness();h.state.crmPanelTab='quick-replies';h.state.settings.waAccounts=[{id:'a',label:'1',userName:'Alice',status:'connected'},{id:'b',label:'2',userName:'Bob',status:'connected'}];
 h.state.settings.sendChannel='baileys';h.state.settings.activeAccountId='b';h.state.settings.liveBaileysAccountId='b';h.state.chats[0].contactName='Grace';
 h.state.settings.quickReplyPinnedIds=['q'];h.state.settings.quickReplyRecentIds=['q'];h.state.toggleQuickReplyPin=()=>{};h.state.recordQuickReplyUsage=()=>{};
 const inserted=[];h.state.applyAiSuggestion=(...args)=>inserted.push(args);
 const nodes=tree=>Array.isArray(tree)?tree.flatMap(nodes):tree?.props?[tree,...nodes(tree.props.children)]:[];
 await h.mount();
 try{
 let shelf=nodes(h.render()).find(n=>n.type==='quick-browser').props;
 assert.deepEqual(shelf.target,{title:'Grace',account:'1: Alice'});assert.strictEqual(shelf.onUsed,h.state.recordQuickReplyUsage);
 const oldContext=shelf.contextKey;h.state.selectedThreadAccount={chatId:'a',accountId:'b'};
 shelf=nodes(h.render()).find(n=>n.type==='quick-browser').props;assert.equal(shelf.target.account,'2: Bob');assert.notEqual(shelf.contextKey,oldContext);
 shelf.onInsert({id:'q',body:'Hello'});assert.deepEqual(inserted,[['Hello','append']]);
 h.state.selectedChatId='b';assert.equal(shelf.onInsert({id:'q',body:'Old target'}),false);assert.equal(inserted.length,1);
 }finally{h.unmount();}
});

test("folder identity edits and moves reject old streaming replies while clone changes reuse the request", async () => {
  const h = harness();
  h.state.settings.chatFolders = [
    { id: 'parent', name: 'Parent', chatIds: [], aiSystemPrompt: 'PARENT', scope: { type: 'account', accountId: 'a' } },
    { id: 'child', name: 'Child', chatIds: ['a'], parentId: 'parent', scope: { type: 'account', accountId: 'a' } },
  ];
  await h.mount(); h.refresh();
  const original = h.requests[0];
  h.state.settings = { ...h.state.settings, chatFolderClones: [{ sourceChatId: 'a', folderId: 'other' }] };
  h.render(); h.fireTimers(); assert.equal(h.requests.length, 1);
  h.state.settings = { ...h.state.settings, chatFolders: h.state.settings.chatFolders.map(f => f.id === 'parent' ? { ...f, aiSystemPrompt: 'NEW ROLE' } : f) };
  h.render(); h.fireTimers(); assert.equal(h.requests.length, 1); h.refresh();
  original.args[3].onProgress(reply('OLD ROLE'));
  original.resolve(reply('OLD FINAL')); await settle();
  assert.deepEqual(h.state.aiSuggestions, []);
  h.requests[1].args[3].onProgress(reply('NEW ROLE candidate'));
  assert.equal(h.state.aiSuggestions[0].text, 'NEW ROLE candidate');
  h.state.settings = { ...h.state.settings, chatFolders: [] };
  h.render(); h.fireTimers(); assert.equal(h.requests.length, 2); h.refresh();
  h.requests[1].resolve(reply('STALE AFTER MOVE')); await settle();
  assert.deepEqual(h.state.aiSuggestions, []);
  h.requests[2].resolve(reply('DEFAULT ROLE')); await settle();
  assert.equal(h.state.aiSuggestions[0].text, 'DEFAULT ROLE'); h.unmount();
});

test("streamed candidates appear while loading and cannot leak across conversations or unmount", async () => {
  const h = harness(); await h.mount(); h.refresh();
  const progressA = h.requests[0].args[3].onProgress;
  progressA(reply("First completed A candidate"));
  assert.equal(h.state.aiSuggestions[0].text, "First completed A candidate");
  assert.ok(JSON.stringify(h.render()).includes("First completed A candidate"), "candidate is visible before completion");
  Object.assign(h.state, { selectedContactId: "b", selectedChatId: "b" }); h.render(); h.refresh();
  progressA(reply("STALE A progress"));
  assert.deepEqual(h.state.aiSuggestions, []);
  Object.assign(h.state, { selectedContactId: "a", selectedChatId: "a" }); h.render(); h.refresh();
  assert.equal(h.requests.length, 3, "returning starts a new request after cancelling obsolete work");
  assert.equal(h.requests[0].args[3].signal.aborted, true);
  assert.equal(h.requests[1].args[3].signal.aborted, true);
  assert.deepEqual(h.state.aiSuggestions, [], "cancelled streaming progress is never replayed");
  h.unmount(); progressA(reply("AFTER UNMOUNT"));
  assert.equal(h.requests[2].args[3].signal.aborted, true);
  assert.deepEqual(h.state.aiSuggestions, []);
  h.requests.forEach(request => request.resolve(reply("done"))); await settle();
});

test("manual requests cannot put an old contact's suggestion into a new conversation", async () => {
  {
    const h = harness(); await h.mount();
    h.refresh();
    assert.equal(h.requests.length, 1);
    Object.assign(h.state, { selectedContactId: "b", selectedChatId: "b" }); h.render(); h.refresh();
    assert.equal(h.requests.length, 2);
    h.requests[1].resolve(reply("B reply")); await settle();
    h.requests[0].resolve(reply("STALE A reply")); await settle();
    assert.equal(h.state.aiSuggestions[0].text, "B reply");
    h.unmount();
  }
});

test("sent replies invalidate old suggestions while receipt changes keep the current context", async () => {
  const h = harness(); await h.mount(); h.refresh();
  h.requests[0].resolve(reply("first")); await settle(); h.render();
  h.state.messagesByChatId = { ...h.state.messagesByChatId, a: h.state.messagesByChatId.a.map(m => ({ ...m, deliveryStatus: "read" })) };
  h.render(); h.fireTimers(); assert.equal(h.requests.length, 1);
  h.state.messagesByChatId = { ...h.state.messagesByChatId, a: [...h.state.messagesByChatId.a, { id: "a-out", chatId: "a", direction: "out", body: "Already answered.", deliveryStatus: "sent", sentAt: "2026-01-01T00:01:00Z" }] };
  h.render(); h.fireTimers(); assert.equal(h.requests.length, 1); h.refresh();
  assert.equal(h.requests[1].args[1].at(-1).body, "Already answered.");
  h.requests[1].resolve(reply("continuation")); await settle(); h.render();
  assert.equal(h.state.aiSuggestions[0].text, "continuation");
  h.state.messagesByChatId = { ...h.state.messagesByChatId, a: h.state.messagesByChatId.a.map(m => ({ ...m, deliveryStatus: "read" })) };
  h.render(); h.fireTimers(); assert.equal(h.requests.length, 2);
  h.state.settings = { ...h.state.settings, customAiModel: "two" }; h.render(); h.fireTimers();
  assert.equal(h.requests.length, 2);
  h.refresh(); h.refresh(); assert.equal(h.requests.length, 3);
  assert.equal(h.requests[2].args[2].customAiModel, "two");
  assert.equal(h.requests[2].args[1].at(-1).body, "Already answered.");
  h.requests[2].resolve(reply("new model")); await settle(); h.render();
  assert.equal(h.state.aiSuggestions[0].text, "new model");
  h.refresh(); assert.equal(h.requests.length, 4); h.unmount();
  h.requests[3].resolve(reply("AFTER UNMOUNT")); await settle();
  assert.equal(h.state.aiSuggestions[0].text, "new model");
});

test("switching away cancels pending work but keeps completed results for instant return", async () => {
  for (const finishBeforeLeaving of [false, true]) {
    const h = harness(); await h.mount(); h.refresh();
    if (finishBeforeLeaving) { h.requests[0].resolve(reply("A cached")); await settle(); h.render(); }
    Object.assign(h.state, { selectedContactId: "b", selectedChatId: "b" }); h.render(); h.refresh();
    assert.equal(h.requests[0].args[3].signal.aborted, !finishBeforeLeaving);
    Object.assign(h.state, { selectedContactId: "a", selectedChatId: "a" }); h.render(); h.fireTimers();
    assert.equal(h.requests[1].args[3].signal.aborted, true);
    if (!finishBeforeLeaving) h.refresh();
    assert.equal(h.requests.length, finishBeforeLeaving ? 2 : 3);
    if (!finishBeforeLeaving) {
      h.requests[0].resolve(reply("cancelled A")); await settle(); assert.deepEqual(h.state.aiSuggestions, []);
      h.requests[2].resolve(reply("A cached")); await settle();
    }
    assert.equal(h.state.aiSuggestions[0].text, "A cached");
    h.requests[1].resolve(reply("cancelled B")); await settle();
    assert.equal(h.state.aiSuggestions[0].text, "A cached", "B cannot overwrite A");
    Object.assign(h.state, { selectedContactId: "b", selectedChatId: "b" }); h.render(); h.refresh();
    h.requests.at(-1).resolve(reply("B cached")); await settle();
    assert.equal(h.state.aiSuggestions[0].text, "B cached");
    h.unmount();
  }
});

test("message bursts await explicit generation, repeated clicks share pending work, and hidden panels stay idle", async () => {
  const h = harness(); await h.mount();
  const addIncoming = id => {
    h.state.messagesByChatId = { ...h.state.messagesByChatId, a: [...h.state.messagesByChatId.a, {
      id, chatId: "a", direction: "in", body: id, sentAt: `2026-01-01T00:0${id}:00Z`,
    }] }; h.render();
  };
  addIncoming("1"); addIncoming("2"); h.fireTimers();
  assert.equal(h.requests.length, 0); h.refresh();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].args[1].length, 3);
  h.refresh(); h.refresh(); assert.equal(h.requests.length, 1);
  h.requests[0].resolve(reply("combined")); await settle(); h.render();
  h.state.crmPanelTab = "quick-replies"; h.render(); addIncoming("3"); h.fireTimers();
  assert.equal(h.requests.length, 1);
  h.state.crmPanelTab = "customer"; h.render(); h.fireTimers(); assert.equal(h.requests.length, 1); h.refresh();
  h.state.crmPanelCollapsed = true; h.render();
  assert.equal(h.requests[1].args[3].signal.aborted, true);
  h.requests[1].resolve(reply("while collapsed")); await settle();
  h.state.crmPanelCollapsed = false; h.render(); h.fireTimers();
  assert.equal(h.requests.length, 2); h.refresh();
  assert.deepEqual(h.state.aiSuggestions, []);
  h.requests[2].resolve(reply("reopened")); await settle();
  assert.equal(h.state.aiSuggestions[0].text, "reopened");
  h.unmount();
});

test("failed requests are retryable and changed incoming text, identity, model and account cannot reuse old suggestions", async () => {
  const h = harness(); await h.mount(); h.refresh();
  h.requests[0].resolve({ ...reply("fallback"), fallback: true }); await settle(); h.render();
  Object.assign(h.state, { selectedContactId: "b", selectedChatId: "b" }); h.render();
  Object.assign(h.state, { selectedContactId: "a", selectedChatId: "a" }); h.render(); h.refresh();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(reply("real")); await settle(); h.render();
  for (const change of [
    () => { h.state.messagesByChatId = { ...h.state.messagesByChatId, a: h.state.messagesByChatId.a.map(m => ({ ...m, body: "edited", transcript: "new transcript" })) }; },
    () => { h.state.settings = { ...h.state.settings, aiSystemPrompt: "different identity" }; },
    () => { h.state.settings = { ...h.state.settings, customAiModel: "two" }; },
    () => { h.state.selectedThreadAccount = { chatId: "a", accountId: "b" }; },
  ]) {
    const before = h.requests.length; change(); h.render(); h.refresh();
    assert.equal(h.requests.length, before + 1);
    h.requests.at(-1).resolve(reply(`revision ${before}`)); await settle(); h.render();
  }
  h.unmount();
});

test("unsent replies reuse suggestions; confirmed sending updates context and rejects older results", async () => {
  const h = harness(); await h.mount(); h.refresh();
  h.state.messagesByChatId = { ...h.state.messagesByChatId, a: [...h.state.messagesByChatId.a, {
    id: "queued", chatId: "a", direction: "out", body: "My answer", deliveryStatus: "queued", sentAt: "2026-01-01T00:01:00Z",
  }] }; h.render(); h.fireTimers();
  h.requests[0].resolve(reply("old unanswered context")); await settle();
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.aiSuggestions[0].text, "old unanswered context");
  h.state.messagesByChatId = { ...h.state.messagesByChatId, a: h.state.messagesByChatId.a.map(m => m.id === "queued" ? { ...m, deliveryStatus: "failed" } : m) };
  h.render(); h.fireTimers();
  assert.equal(h.requests.length, 1, "failed reply restores the cached unanswered context");
  assert.equal(h.state.aiSuggestions[0].text, "old unanswered context");
  h.state.messagesByChatId = { ...h.state.messagesByChatId, a: h.state.messagesByChatId.a.map(m => m.id === "queued" ? { ...m, deliveryStatus: "sent" } : m) };
  h.render(); h.fireTimers();
  assert.equal(h.requests.length, 1); h.refresh();
  assert.deepEqual(h.state.aiSuggestions, []);
  h.requests[0].args[3].onProgress(reply("STALE PROGRESS"));
  assert.deepEqual(h.state.aiSuggestions, []);
  h.requests[1].resolve(reply("next message")); await settle();
  assert.equal(h.state.aiSuggestions[0].text, "next message");
  h.unmount();
});

test("empty conversations and conversations with only my sent messages can offer suggestions", async () => {
  for (const messages of [[], [{ id: "own", chatId: "a", direction: "out", body: "Bonjour", deliveryStatus: "sent", sentAt: "2026-01-01T00:00:00Z" }]]) {
    const h = harness(); h.state.messagesByChatId.a = messages;
    await h.mount(); h.refresh();
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0].args[1], messages);
    h.requests[0].resolve(reply("start or continue")); await settle();
    assert.equal(h.state.aiSuggestions[0].text, "start or continue");
    h.unmount();
  }
});

test("another conversation receiving messages does not rebuild the selected conversation's AI context", async () => {
  const h = harness(); await h.mount(); h.refresh();
  h.requests[0].resolve(reply("keep")); await settle(); h.render();
  const before = h.contextReads;
  h.state.messagesByChatId = { ...h.state.messagesByChatId, b: [...h.state.messagesByChatId.b, {
    id: "unrelated", chatId: "b", direction: "in", body: "Other account", sentAt: "2026-01-01T00:01:00Z",
  }] }; h.render(); h.fireTimers();
  assert.equal(h.contextReads, before);
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.aiSuggestions[0].text, "keep");
  h.unmount();
});

test("manual drafting and new messages stay idle until an explicit refresh", async () => {
  const h = harness(); await h.mount();
  markManualSuggestionContext(getSuggestionContextKey(h.state.contacts[0], h.state.messagesByChatId.a, h.state.settings, "a"));
  h.fireTimers(); assert.equal(h.requests.length, 0);
  h.refresh(); assert.equal(h.requests.length, 1);
  h.requests[0].resolve(reply("explicit refresh")); await settle(); h.render();
  h.state.messagesByChatId = { ...h.state.messagesByChatId, a: [...h.state.messagesByChatId.a, {
    id: "new-turn", chatId: "a", accountId: "a", direction: "in", body: "New question", sentAt: "2026-01-01T01:00:00Z",
  }] }; h.render(); h.fireTimers(); assert.equal(h.requests.length, 1); h.refresh();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(reply("new turn")); await settle(); h.unmount();
});
