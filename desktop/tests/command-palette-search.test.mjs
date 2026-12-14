import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findPaletteMessages } from "../src/lib/paletteMessageSearch.ts";

const source = fileURLToPath(new URL("../src", import.meta.url));
const mocks = {
  react: `export const useState = i => globalThis.paletteHooks.state(i);
    export const useRef = i => globalThis.paletteHooks.ref(i);
    export const useEffect = (fn, deps) => globalThis.paletteHooks.effect(fn, deps);
    export const useMemo = fn => fn();
    export const useDeferredValue = value => globalThis.paletteHooks.defer?.(value) ?? value;`,
  "react/jsx-runtime": "export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;",
  "lucide-react": ["Search", "MessageSquare", "User", "Phone", "CalendarCheck", "BarChart3", "Settings", "FileText", "Loader2", "Activity", "Megaphone"]
    .map(icon => `export const ${icon} = '${icon}';`).join("\n"),
  "@/store/appStore": "export const useAppStore = select => select(globalThis.paletteState);useAppStore.getState = () => globalThis.paletteState;",
  "@/i18n": "const t = key => key; export const useI18n = () => ({ t });",
};
const built = await build({
  stdin: { resolveDir: source, contents: `export { CommandPalette } from './components/CommandPalette.tsx';
    export { createContactWorkspaceActions } from './store/contactWorkspaceActions.ts';
    export { beginDataRestore } from './store/restoreGuard.ts';` },
  alias: { "@": source }, bundle: true, write: false, format: "esm", jsx: "automatic",
  plugins: [{ name: "palette-test", setup(plugin) {
    plugin.onResolve({ filter: /.*/ }, ({ path }) => mocks[path] ? { path, namespace: "mock" } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path] }));
  } }],
});
const { CommandPalette, beginDataRestore, createContactWorkspaceActions } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

function findNode(node, matches) {
  if (Array.isArray(node)) return node.map(child => findNode(child, matches)).find(Boolean);
  if (matches(node)) return node;
  return node?.props?.children && findNode(node.props.children, matches);
}

function mountPalette(t, state) {
  const previousWindow = globalThis.window;
  const previousState = globalThis.paletteState;
  const previousHooks = globalThis.paletteHooks;
  const timers = new Set();
  const slots = [], effects = [];
  let index = 0;
  globalThis.window = {
    addEventListener() {}, removeEventListener() {},
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
  };
  globalThis.paletteHooks = {
    state(initial) { const slot = slots[index++] ?? (slots[index - 1] = { value: initial }); return [slot.value, value => { slot.value = value; }]; },
    ref(initial) { return slots[index++] ?? (slots[index - 1] = { current: initial }); },
    effect(fn, deps) {
      const i = index++;
      const old = slots[i];
      if (old && deps.every((value, n) => value === old.deps[n])) return;
      effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  globalThis.paletteState = state;
  t.after(() => {
    for (const slot of slots) slot?.cleanup?.();
    globalThis.window = previousWindow;
    globalThis.paletteState = previousState;
    globalThis.paletteHooks = previousHooks;
  });
  const render = () => { index = 0; const tree = CommandPalette(); for (const effect of effects.splice(0)) effect(); return tree; };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const search = async value => {
    findNode(render(), node => node?.type === "input").props.onChange({ target: { value } });
    render();
    for (const timer of timers) { timers.delete(timer); timer(); }
    await settle();
  };
  return { render, search, settle };
}

test("palette skips superseded disk searches and discards a result across data restore", async t => {
  const calls = [];
  const { render, search, settle } = mountPalette(t, {
    commandOpen: true, contacts: [], chats: [], messages: [], followUps: [], phones: [],
    searchMessagesGlobal(query) { return new Promise(resolve => calls.push({ query, resolve })); },
  });

  await search("first");
  await search("second");
  await search("third");
  assert.deepEqual(calls.map(item => item.query), ["first"]);
  calls[0].resolve([{ id: "old", body: "first old result" }]);
  await settle();
  assert.deepEqual(calls.map(item => item.query), ["first", "third"]);
  assert.doesNotMatch(JSON.stringify(render()), /first old result/);

  const finishRestore = beginDataRestore();
  finishRestore();
  calls[1].resolve([{ id: "restored-away", body: "third old data" }]);
  await settle();
  assert.doesNotMatch(JSON.stringify(render()), /third old data/);
  await search("current");
  calls.at(-1).resolve([{ id: "current", body: "current committed result" }]);
  await settle();
  assert.match(JSON.stringify(render()), /current committed result/);
});

test("global message ranking keeps the best 24 results and preserves memory precedence and ties", () => {
  const sentAt = "2026-12-07T12:00:00.000Z";
  const base = Array.from({ length: 32 }, (_, index) => ({
    id: `match-${index}`, body: "find this", sentAt,
  }));
  const disk = [
    { id: base[0].id, mediaFileName: "find but stale", sentAt },
    { id: "attachment", mediaFileName: "find this.pdf", sentAt },
    { id: "late-match", body: "find this", sentAt: "2026-12-08T12:00:00.000Z" },
  ];
  const expected = ["attachment", "late-match", ...base.slice(0, 22).map(message => message.id)];
  assert.deepEqual(findPaletteMessages(base, disk, "find").map(message => message.id), expected);
  assert.deepEqual(findPaletteMessages(base, disk, "find").map(message => message.id), expected);
  const spanning = { id: "spans-fields", body: "hello", mediaCaption: "world", sentAt };
  assert.deepEqual(findPaletteMessages([spanning], [], "hello world"), [spanning]);
  assert.deepEqual(findPaletteMessages([{ ...spanning, body: "changed" }], [], "hello world"), []);
});

test("deferred search cannot activate results from the previous query", async t => {
  const { render, search } = mountPalette(t, {
    commandOpen: true, contacts: [], chats: [], followUps: [], phones: [],
    messages: [{ id: "old", body: "first old result" }],
    searchMessagesGlobal: async () => [],
  });
  await search("first");
  globalThis.paletteHooks.defer = () => "first";
  const input = node => node?.type === "input";
  findNode(render(), input).props.onChange({ target: { value: "second" } });
  const pending = render();
  const result = findNode(pending, node => node?.props?.["data-palette-idx"] === 0);
  assert.equal(result.props.disabled, true);
  assert.doesNotThrow(() => findNode(pending, input).props.onKeyDown({ key: "Enter" }));
});

test("contact and chat search results open the account that has the conversation", async t => {
  const state = {
    commandOpen: true,
    contacts: [
      { id: "import", name: "Alice", phone: "+12025550100", accountId: "wa-a" },
      { id: "active", name: "Alice", phone: "+12025550100", accountId: "wa-b" },
    ],
    chats: [
      { id: "placeholder", contactId: "import", contactName: "Alice", accountId: "wa-a", lastMessage: "", hasMessageHistory: false },
      { id: "actual", contactId: "active", contactName: "Alice", accountId: "wa-b", lastMessage: "Previous chat", hasMessageHistory: true },
    ],
    messages: [], followUps: [], phones: [], draftReplyByChatId: {},
    settings: { sendChannel: "baileys", activeAccountId: "wa-a", liveBaileysAccountId: "wa-a" },
    searchMessagesGlobal: async () => [],
    setCommandOpen() {},
  };
  Object.assign(state, createContactWorkspaceActions({
    getState: () => state, setState: patch => Object.assign(state, patch),
    scheduleStatsRecompute() {}, persist() {},
  }));
  const { render, search, settle } = mountPalette(t, state);
  const clickResult = async index => {
    findNode(render(), node => node?.props?.["data-palette-idx"] === index).props.onClick();
    await settle();
  };

  await search("alice");
  await clickResult(0);
  assert.equal(state.selectedContactId, "active");
  assert.deepEqual(state.selectedThreadAccount, { chatId: "actual", accountId: "wa-b" });
  assert.equal(state.chats.length, 2);

  await search("palette.chatLabel");
  await clickResult(0);
  assert.deepEqual(state.selectedThreadAccount, { chatId: "actual", accountId: "wa-b" });

  state.openContactWorkspace("import");
  assert.deepEqual(state.selectedThreadAccount, { chatId: "placeholder", accountId: "wa-a" });

  state.messages = [{ id: "hit", chatId: "placeholder", contactId: "import", accountId: "wa-b",
    direction: "in", body: "Shared history result", sentAt: "2026-12-01T10:00:00Z" }];
  state.chats[0].hasMessageHistory = true;
  await search("alice");
  await clickResult(0);
  assert.deepEqual(state.selectedThreadAccount, { chatId: "placeholder", accountId: "wa-a" });

  state.ensureMessageInMemory = async () => {};
  await search("Shared history result");
  await clickResult(0);
  assert.deepEqual(state.selectedThreadAccount, { chatId: "placeholder", accountId: "wa-b" });
  assert.equal(state.focusMessageId, "hit");
  assert.equal(state.chats[0].accountId, "wa-a");
});
