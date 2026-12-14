import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const mocks = {
  react:
    "export const useState=i=>globalThis.modalHooks.state(i);export const useRef=i=>globalThis.modalHooks.ref(i);export const useEffect=(fn,deps)=>globalThis.modalHooks.effect(fn,deps);export const useMemo=(fn,deps)=>globalThis.modalHooks.memo(fn,deps);",
  "react/jsx-runtime":
    "export const Fragment='fragment';export const jsx=(type,props)=>typeof type==='function'?type(props):{type,props};export const jsxs=jsx;",
  "lucide-react":
    "export const ClipboardPaste='paste',FileSpreadsheet='sheet',Sparkles='sparkles',Upload='upload',X='close';",
  "@/store/appStore": "export const useAppStore=f=>f(globalThis.modalState);",
  "@/i18n":
    "export const useI18n=()=>({t:(key,params)=>key+(params?JSON.stringify(params):'')});",
  "@/components/ui/primitives":
    "export const Button='button',Input='input',Textarea='textarea';",
  "@/lib/bridge":
    "export const savePhoneContacts=async()=>({saved:0,exists:0,failed:0});",
  "@/lib/baileys":
    "export const baileysSaveContacts=async(account,rows,options)=>{globalThis.modalCalls.push(['cloud',account,rows]);if(globalThis.modalCloudFailure===account)throw Error('Connection lost');options?.onProgress?.({completed:rows.length,total:rows.length,saved:rows.length,failed:0});return {saved:rows.length,failed:0};};",
};

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  entryPoints: [root + "src/components/settings/ContactImportModal.tsx"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  alias: { "@": root + "src" },
  plugins: [
    {
      name: "contact-import-modal-boundaries",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) =>
          mocks[args.path] ? { path: args.path, namespace: "mock" } : undefined
        );
        builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
          contents: mocks[args.path],
        }));
      },
    },
  ],
});

const { ContactImportModal } = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].text).toString("base64")
);

const collectNodes = (tree) =>
  Array.isArray(tree)
    ? tree.flatMap(collectNodes)
    : tree?.props
      ? [tree, ...collectNodes(tree.props.children)]
      : [];
const collectText = (tree) =>
  Array.isArray(tree)
    ? tree.map(collectText).join("")
    : tree?.props
      ? collectText(tree.props.children)
      : typeof tree === "string" || typeof tree === "number"
        ? String(tree)
        : "";

function importFixture(t) {
  const originalWindow = globalThis.window;
  globalThis.window = new EventTarget();
  const cells = [];
  const effects = [];
  let cursor = 0;
  globalThis.modalCalls = [];
  globalThis.modalCloudFailure = undefined;
  globalThis.modalHooks = {
    state(initial) {
      const index = cursor++;
      if (!(index in cells)) {
        cells[index] = typeof initial === "function" ? initial() : initial;
      }
      return [
        cells[index],
        (next) => {
          cells[index] = typeof next === "function" ? next(cells[index]) : next;
        },
      ];
    },
    ref(initial) {
      return (cells[cursor++] ??= { current: initial });
    },
    memo(fn, deps) {
      const index = cursor++;
      const previous = cells[index];
      if (previous && deps.every((dep, idx) => Object.is(dep, previous.deps[idx]))) return previous.value;
      const value = fn();
      cells[index] = { deps, value };
      return value;
    },
    effect(fn, deps) {
      const index = cursor++;
      const prev = cells[index];
      if (prev && deps.every((val, idx) => Object.is(val, prev.deps[idx]))) return;
      cells[index] = { deps, cleanup: prev?.cleanup };
      effects.push(() => {
        cells[index].cleanup?.();
        cells[index].cleanup = fn();
      });
    },
  };

  globalThis.modalState = {
    contacts: [
      { id: "c-grp", accountId: "wa-mtuino4o", name: "群成员", phone: "+243972816141" },
      { id: "c-vip", accountId: "wa-mtuino4o", name: "VIP Sabrina", phone: "+237656136816" },
    ],
    settings: {
      sendChannel: "baileys",
      liveBaileysAccountId: "wa-1",
      waAccounts: [
        { id: "wa-1", label: "1", userName: "Primary", status: "connected", sort: 0 },
        { id: "wa-mtuino4o", label: "2", userName: "Alex", status: "connected", sort: 1 },
      ],
    },
    baileysUi: { connection: "connected" },
    phones: [],
    selectedPhoneId: null,
    bridge: { connected: false, deviceId: null },
    importContacts: (rows) => {
      globalThis.modalCalls.push(["create", rows]);
      return rows.length;
    },
    batchUpdateContacts: (ids, patch) => {
      globalThis.modalCalls.push(["update", ids, patch]);
      return ids.length;
    },
    pushToast: (...args) => globalThis.modalCalls.push(["toast", ...args]),
  };

  const props = { open: true, onClose: () => {}, accountId: "wa-mtuino4o" };
  const render = () => {
    let tree;
    for (let pass = 0; pass < 2; pass++) {
      cursor = 0;
      tree = ContactImportModal(props);
      while (effects.length) effects.shift()();
    }
    return collectNodes(tree);
  };

  t.after(() => {
    for (const cell of cells) cell?.cleanup?.();
    globalThis.window = originalWindow;
  });
  return { render, state: globalThis.modalState };
}

test("ContactImportModal shows formatted account name, exposes duplicate rows, and supports updating unnamed duplicates + WhatsApp cloud sync", async (t) => {
    const { render } = importFixture(t);
    let tree = render();
    assert.ok(
      tree.some((node) => node.type === "p" && collectText(node).includes("2: Alex")),
      "Header must show formatted account display label instead of raw account ID"
    );

    tree
      .find((node) => node.type === "textarea")
      .props.onChange({
        target: {
          value: "apot Israël\t243972816141\nHélène\t237656136816\ntossarock4\t22959274995",
        },
      });
    tree = render();

    // Default mode treats all unique pasted numbers as importable (0 duplicates unless repeated in paste)
    assert.ok(tree.some((node) => node.type === "button" && collectText(node) === "contactImport.importable 3"));
    assert.ok(tree.some((node) => node.type === "button" && collectText(node) === "contactImport.duplicates 0"));

    const submitButton = tree.find(
      (node) =>
        node.type === "button" &&
        collectText(node).startsWith("contactImport.saveAndSync")
    );
    assert.ok(submitButton);
    await submitButton.props.onClick();

    const created = globalThis.modalCalls.find((call) => call[0] === "create")[1];
    assert.equal(created.length, 1);
    assert.equal(created[0].phone, "+22959274995");

    const updated = globalThis.modalCalls.filter((call) => call[0] === "update");
    assert.equal(updated.length, 2);
    assert.deepEqual(updated[0][1], ["c-grp"]);
    assert.equal(updated[0][2].name, "apot Israël");
    assert.deepEqual(updated[1][1], ["c-vip"]);
    assert.equal(updated[1][2].name, "Hélène");

    const cloud = globalThis.modalCalls.find((call) => call[0] === "cloud");
    assert.equal(cloud[1], "wa-mtuino4o");
    assert.equal(cloud[2].length, 3);
});

function selectDistribution(render) {
  render().find(node => node.type === "select" && node.props.value === "single")
    .props.onChange({ target: { value: "distribute" } });
  render().find(node => node.type === "button" && collectText(node) === "contactImport.selectAllAccounts")
    .props.onClick();
}

const enterContacts = (render, value) => render().find(node => node.type === "textarea")
  .props.onChange({ target: { value } });

const syncButton = (tree) => tree.find(node =>
  node.type === "button" && collectText(node).startsWith("contactImport.saveAndSync"));

test("typing and quota changes reuse the existing contact index in both import modes", (t) => {
  const { render, state } = importFixture(t);
  let phoneReads = 0;
  const contact = number => ({
    id: "existing", accountId: "wa-mtuino4o", name: "Existing",
    get phone() {
      phoneReads++;
      return number;
    },
  });
  state.contacts = [contact("+12025550101")];
  enterContacts(render, "+12025550101");
  render();
  assert.ok(phoneReads > 0);
  phoneReads = 0;
  enterContacts(render, "+12025550101\n+12025550102");
  render();
  assert.equal(phoneReads, 0, "single-account typing should not reread the address book");

  selectDistribution(render);
  render();
  assert.ok(phoneReads > 0);
  phoneReads = 0;
  render().find(node => node.type === "input" &&
    node.props["aria-label"]?.includes("contactImport.distributionAccountLimit") &&
    node.props["aria-label"]?.includes("2: Alex")).props.onChange({ target: { value: "3" } });
  enterContacts(render, "+12025550101\n+12025550102\n+12025550103");
  render();
  assert.equal(phoneReads, 0, "adjusting limits or editing the text should only process import rows");

  state.contacts = [contact("+12025550103")];
  render().find(node => node.type === "select" && node.props.value === "overwrite")
    .props.onChange({ target: { value: "skip" } });
  const tree = render();
  assert.ok(phoneReads > 0, "contact changes must refresh duplicate detection");
  const updatedMatch = tree.find(node => node.type === "select" &&
    node.props["aria-label"] === 'contactImport.rowTargetAccount{"line":3}');
  assert.match(collectText(updatedMatch.props.children[0]), /2: Alex/);
  const updatedRow = tree.find(node => node.type === "tr" && collectNodes(node).includes(updatedMatch));
  assert.match(collectText(updatedRow), /contactImport\.status\.existingNamed/);
});

test("100 contacts distribute evenly between ten checked accounts in the preview, CRM and WhatsApp", async (t) => {
  const { render, state } = importFixture(t);
  state.contacts = [];
  state.settings.waAccounts.push(...Array.from({ length: 8 }, (_, index) => ({
    id: `extra-${index}`, label: `Account ${index + 3}`, status: "connected",
  })));
  selectDistribution(render);
  enterContacts(render, [
    "Name\tPhone",
    ...Array.from({ length: 100 }, (_, index) => `Name ${index}\t+1202555${String(index).padStart(4, "0")}`),
  ].join("\n"));
  const tree = render();
  assert.equal(tree.filter(node => node.type === "span" && collectText(node) === 'contactImport.accountCount{"count":10}').length, 10);
  await syncButton(tree).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const created = modalCalls.find(([kind]) => kind === "create")[1];
  assert.equal(created.length, 100);
  assert.equal(new Set(created.map(contact => contact.phone)).size, 100);
  const cloud = modalCalls.filter(([kind]) => kind === "cloud");
  assert.equal(cloud.length, 10);
  for (const account of state.settings.waAccounts) {
    const localPhones = created.filter(contact => contact.accountId === account.id).map(contact => contact.phone);
    assert.equal(localPhones.length, 10);
    assert.deepEqual(cloud.find(([, id]) => id === account.id)[2].map(row => row.phoneE164), localPhones);
  }
});

test("per-account limits are visible before paste, reserve slots, and block incomplete or over-limit imports", async (t) => {
  const { render, state } = importFixture(t);
  state.contacts = [];
  selectDistribution(render);
  const setLimit = (account, value) => render().find(node =>
    node.type === "input" && node.props["aria-label"]?.startsWith("contactImport.distributionAccountLimit") &&
    node.props["aria-label"].includes(account)).props.onChange({ target: { value } });
  const hasCount = (tree, count) => tree.some(node =>
    node.type === "span" && collectText(node) === `contactImport.accountCount{"count":${count}}`);
  const hasAlert = (tree, key) => tree.some(node =>
    node.props.role === "alert" && collectText(node).includes(key));

  assert.ok(hasCount(render(), 0));
  setLimit("1: Primary", "2");
  setLimit("2: Alex", "1");
  enterContacts(render, Array.from({ length: 5 }, (_, index) => `Contact ${index}\t+1202555010${index}`).join("\n"));
  let tree = render();
  assert.ok(hasAlert(tree, 'contactImport.distributionPending{"count":2}'));
  assert.ok(syncButton(tree).props.disabled);
  assert.equal(tree.filter(node => node.type === "option" && collectText(node) === "contactImport.distributionUnassigned").length, 2);

  setLimit("2: Alex", "");
  tree = render();
  assert.ok(hasCount(tree, 2) && hasCount(tree, 3));
  assert.equal(syncButton(tree).props.disabled, false);
  const row = tree.find(node => node.type === "select" && node.props["aria-label"] === 'contactImport.rowTargetAccount{"line":3}');
  row.props.onChange({ target: { value: "wa-1" } });
  setLimit("1: Primary", "0");
  tree = render();
  assert.ok(hasAlert(tree, 'contactImport.distributionOverLimit{"count":1}'));
  assert.ok(syncButton(tree).props.disabled);
  assert.equal(modalCalls.length, 0);

  setLimit("1: Primary", "2");
  await syncButton(render()).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const local = modalCalls.find(([kind]) => kind === "create")[1];
  assert.deepEqual(local.filter(contact => contact.accountId === "wa-1").map(contact => contact.name), ["Contact 0", "Contact 2"]);
  assert.deepEqual(local.filter(contact => contact.accountId === "wa-mtuino4o").map(contact => contact.name), ["Contact 1", "Contact 3", "Contact 4"]);
});

test("manual assignments override balancing, existing contacts stay put, and one cloud failure leaves the other account eligible", async (t) => {
  const { render, state } = importFixture(t);
  state.contacts[1] = { ...state.contacts[1], accountId: undefined, boundPhoneId: "wa-mtuino4o" };
  selectDistribution(render);
  enterContacts(render, "Existing\t+237656136816\nNew\t+12025550174\nDuplicate\t+12025550174\nInvalid\t?");
  let tree = render();
  const overrides = tree.filter(node => node.type === "select" && node.props["aria-label"]?.startsWith("contactImport.rowTargetAccount"));
  assert.equal(overrides.length, 2, "in-batch duplicates and invalid numbers cannot receive accounts");
  assert.match(collectText(overrides[0].props.children[0]), /2: Alex/);
  assert.match(collectText(overrides[1].props.children[0]), /1: Primary/);
  enterContacts(render, "Existing\t+237656136816\nManual\t+12025550174\nAutomatic\t+12025550175");
  tree = render();
  tree.filter(node => node.type === "select" && node.props["aria-label"]?.startsWith("contactImport.rowTargetAccount"))[1]
    .props.onChange({ target: { value: "wa-mtuino4o" } });
  state.baileysUi.connection = "disconnected";
  tree = render();
  assert.ok(syncButton(tree).props.disabled);
  assert.equal(modalCalls.length, 0);

  state.baileysUi.connection = "connected";
  globalThis.modalCloudFailure = "wa-mtuino4o";
  await syncButton(render()).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const created = modalCalls.find(([kind]) => kind === "create")[1];
  assert.deepEqual(created.map(({ accountId, name }) => [name, accountId]), [
    ["Manual", "wa-mtuino4o"],
    ["Automatic", "wa-1"],
  ]);
  assert.deepEqual(modalCalls.find(([kind]) => kind === "update")[1], ["c-vip"]);
  const cloud = modalCalls.filter(([kind]) => kind === "cloud");
  assert.deepEqual(cloud.map(([, id, rows]) => [id, rows.map(row => row.phoneE164)]), [
    ["wa-mtuino4o", ["+12025550174", "+237656136816"]],
    ["wa-1", ["+12025550175"]],
  ]);
  const [, summary, tone] = modalCalls.find(([kind]) => kind === "toast");
  assert.match(summary, /distributionCloudUnconfirmed\{"count":2\}/);
  assert.match(summary, /distributionCloudIssues.*2: Alex/);
  assert.equal(tone, "info");
});
