import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const mocks = {
  react:
    "export const useState=i=>globalThis.tplHooks.state(i);export const useRef=i=>globalThis.tplHooks.ref(i);export const useMemo=f=>f();export const useEffect=()=>{};",
  "react/jsx-runtime":
    'export const Fragment="fragment";export const jsx=(type,props)=>({type,props});export const jsxs=jsx;',
  "@/components/ui/primitives":
    'export const Input="input",Button="button",Textarea="textarea";',
  "lucide-react":
    'export const Bookmark="icon",MessageSquareText="icon",Users="icon",Mic="mic",Square="square",X="x",Clock3="clock",Trash2="trash",XCircle="cancel";',
  "@/store/appStore":
    'export const useAppStore=f=>f(globalThis.tplState);useAppStore.getState=()=>globalThis.tplState;useAppStore.setState=patch=>Object.assign(globalThis.tplState,patch);export const flushPersist=async()=>{if(globalThis.tplState.failPersist)throw Error("disk full");globalThis.tplState.persisted++;};',
  "@/i18n":
    'export const useI18n=()=>({t:(k,p)=>k+(p?JSON.stringify(p):""),locale:"en"});export const translateCurrent=k=>k;',
  "@/lib/exportData": null,
};

const built = await build({
  stdin: {
    contents: `
      export {
        buildTemplateDraftFromPlan,
        collectTemplateCategories,
        filterScheduledPlanTemplates,
        MAX_SCHEDULED_PLAN_TEMPLATES,
        normalizeScheduledPlanTemplates,
      } from './src/lib/scheduledPlanTemplates.ts';
      export { ScheduledPlanDialog } from './src/components/chat/ScheduledPlanDialog.tsx';
      export { SettingsScheduledMessagesPanel } from './src/components/settings/SettingsScheduledMessagesPanel.tsx';
      export { ScheduledPlanTemplatesPanel } from './src/components/settings/ScheduledPlanTemplatesPanel.tsx';
      export { ScheduledPlanTemplateDialog } from './src/components/settings/ScheduledPlanTemplateDialog.tsx';
      export { saveScheduledPlanTemplate, duplicateScheduledPlanTemplate, deleteScheduledPlanTemplate } from './src/lib/scheduledPlanTemplateActions.ts';
      export { buildSettingsSafe, parseBackupJson } from './src/lib/exportData.ts';
      export { normalizeLoadedSettings } from './src/store/settingsDefaults.ts';
    `,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  jsx: "automatic",
  alias: {
    "@": fileURLToPath(new URL("../src", import.meta.url)),
    "@shared": fileURLToPath(new URL("../../shared", import.meta.url)),
  },
  plugins: [
    {
      name: "plan-template-boundaries",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (a) =>
          mocks[a.path] ? { path: a.path, namespace: "mock" } : undefined
        );
        b.onLoad({ filter: /.*/, namespace: "mock" }, (a) => ({ contents: mocks[a.path] }));
      },
    },
  ],
});

const {
  buildTemplateDraftFromPlan,
  collectTemplateCategories,
  filterScheduledPlanTemplates,
  MAX_SCHEDULED_PLAN_TEMPLATES,
  normalizeScheduledPlanTemplates,
  ScheduledPlanDialog,
  SettingsScheduledMessagesPanel,
  ScheduledPlanTemplatesPanel,
  ScheduledPlanTemplateDialog,
  saveScheduledPlanTemplate,
  duplicateScheduledPlanTemplate,
  deleteScheduledPlanTemplate,
  buildSettingsSafe,
  parseBackupJson,
  normalizeLoadedSettings,
} = await import(
  "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64")
);

const media = {
  dataUrl: "data:image/png;base64,AA==",
  mimeType: "image/png",
  fileName: "promo.png",
  kind: "image",
  size: 1,
};

const nodes = (tree) =>
  Array.isArray(tree) ? tree.flatMap(nodes) : tree?.props ? [tree, ...nodes(tree.props.children)] : [];

function fixture() {
  const state = {
    hydrated: true,
    uiReady: true,
    persisted: 0,
    failPersist: false,
    messages: [
      { id: "m1", chatId: "chat-1", contactId: "c1", accountId: "a", direction: "in", body: "hi", timestamp: new Date().toISOString() },
    ],
    chats: [
      { id: "chat-1", contactId: "c1", accountId: "a", hasMessageHistory: true },
    ],
    contacts: [
      { id: "c1", name: "Alice", phone: "+12025550101", accountId: "a" },
    ],
    settings: {
      waAccounts: [{ id: "a", label: "Account A" }],
      quickReplies: [{ id: "qr-1", title: "Greeting", body: "Hello from QR", category: "opening" }],
      scheduledPlans: [],
      scheduledPlanTemplates: [],
      scheduledMessages: [],
      chatFolders: [],
      chatFolderClones: [],
    },
    broadcastCampaigns: [],
    toasts: [],
    updateSettings(patch) {
      state.settings = { ...state.settings, ...patch };
    },
    pushToast(msg, tone) {
      state.toasts.push({ msg, tone });
    },
    requestConfirm: async () => true,
  };
  globalThis.tplState = state;
  return state;
}

function harness(component, props = {}) {
  const state = fixture();
  const childSlots = new Map();
  let slots = [];
  let cursor = 0;
  let tree;
  let closed = 0;
  const expandable = new Set([
    "ScheduledPlansPanel",
    "LegacyScheduledMessagesPanel",
    "ScheduledPlanTemplatesPanel",
    "ScheduledPlanTemplateDialog",
    "ScheduledPlanDialog",
  ]);
  globalThis.tplHooks = {
    state(i) {
      const at = cursor++;
      if (!(at in slots)) slots[at] = typeof i === "function" ? i() : i;
      const currentSlots = slots;
      return [
        slots[at],
        (v) => {
          currentSlots[at] = typeof v === "function" ? v(currentSlots[at]) : v;
        },
      ];
    },
    ref(i) {
      const at = cursor++;
      return slots[at] ?? (slots[at] = { current: i });
    },
  };
  const expand = (node) =>
    Array.isArray(node)
      ? node.map(expand)
      : !node?.props
        ? node
        : expandable.has(node.type?.name)
          ? mountChild(node)
          : { ...node, props: { ...node.props, children: expand(node.props.children) } };
  let mounted = new Set();
  function mountChild(node) {
    mounted.add(node.type);
    const parentSlots = slots;
    const parentCursor = cursor;
    slots = childSlots.get(node.type) || [];
    cursor = 0;
    const result = node.type(node.props);
    childSlots.set(node.type, slots);
    slots = parentSlots;
    cursor = parentCursor;
    return expand(result);
  }
  const h = {
    state,
    get closed() {
      return closed;
    },
    render() {
      cursor = 0;
      mounted = new Set();
      tree = expand(component({ ...props, onClose() { closed += 1; } }));
      for (const key of childSlots.keys()) {
        if (!mounted.has(key)) childSlots.delete(key);
      }
      return tree;
    },
    nodes: () => nodes(tree),
    find(label) {
      return (
        h.nodes().find((n) => n.props.children === label || n.props["aria-label"] === label) ||
        h.nodes().find((n) => n.type === "button" && Array.isArray(n.props.children) && n.props.children.includes(label))
      );
    },
    async click(label) {
      const n = h.find(label);
      assert.ok(n, "missing " + label);
      assert.ok(!n.props.disabled, "disabled " + label);
      await n.props.onClick();
      for (let i = 0; i < 12; i++) await Promise.resolve();
      h.render();
    },
    async submit() {
      await h.nodes().find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
      for (let i = 0; i < 12; i++) await Promise.resolve();
      h.render();
    },
  };
  h.render();
  return h;
}

test("normalizeScheduledPlanTemplates, category collection, and filtering handle valid and corrupt inputs", () => {
  const valid = normalizeScheduledPlanTemplates([
    {
      id: "t1",
      title: "  Icebreaker Pack  ",
      category: " New Leads ",
      text: "Hi!",
      media,
      steps: [{ text: "Follow up", gapSec: 120 }],
      gapSec: 45,
      gapMaxSec: 90,
      quietHours: { start: "22:00", end: "08:00" },
      audioMode: "voice",
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:00.000Z",
    },
    { id: "t1", title: "Duplicate id dropped", text: "dup" },
    { id: "empty", title: "Empty dropped", text: "   " },
    { id: "t2", title: "Promo", category: "Promo", text: "Discount 20%", updatedAt: "2026-12-03T10:00:00.000Z" },
  ]);
  assert.equal(valid.length, 2);
  assert.equal(valid[0].title, "Icebreaker Pack");
  assert.equal(valid[0].category, "New Leads");
  assert.deepEqual(collectTemplateCategories(valid), ["New Leads", "Promo"]);
  assert.deepEqual(filterScheduledPlanTemplates(valid, "discount", "all").map((t) => t.id), ["t2"]);
  assert.deepEqual(filterScheduledPlanTemplates(valid, "", "New Leads").map((t) => t.id), ["t1"]);

  const draft = buildTemplateDraftFromPlan({
    title: "Saved Plan",
    text: "Step 1",
    media,
    steps: [{ text: "Step 2", gapSec: 60 }],
    gapSec: 30,
    gapMaxSec: 60,
    quietHours: { start: "22:00", end: "07:00" },
    nativeMedia: true,
    audioMode: "audio",
  });
  draft.steps[0].text = "Mutated";
  assert.equal(draft.steps[0].text, "Mutated");
});

test("saveScheduledPlanTemplate, duplicate, and delete validate inputs and roll back on persist failure", async () => {
  const state = fixture();
  await assert.rejects(() => saveScheduledPlanTemplate({ title: "  ", text: "hi" }), /titleRequired/);

  const saved = await saveScheduledPlanTemplate({
    title: "3-Step Onboarding",
    category: "Onboarding",
    text: "Welcome!",
    media,
    steps: [{ text: "Catalog", gapSec: 45 }],
    gapSec: 30,
    gapMaxSec: 60,
    quietHours: { start: "22:00", end: "08:00" },
    audioMode: "voice",
  });
  assert.equal(state.settings.scheduledPlanTemplates.length, 1);

  state.failPersist = true;
  await assert.rejects(() => deleteScheduledPlanTemplate(saved.id), /disk full/);
  assert.equal(state.settings.scheduledPlanTemplates.length, 1, "delete failure rolls back state");

  await assert.rejects(
    () => saveScheduledPlanTemplate({ title: "Edited", text: "Changed" }, saved.id),
    /disk full/
  );
  assert.equal(state.settings.scheduledPlanTemplates[0].title, "3-Step Onboarding");

  state.failPersist = false;
  const copy = await duplicateScheduledPlanTemplate(saved.id, " (Copy)");
  assert.equal(copy.title, "3-Step Onboarding (Copy)");
  assert.equal(state.settings.scheduledPlanTemplates.length, 2);

  state.settings.scheduledPlanTemplates = Array.from({ length: MAX_SCHEDULED_PLAN_TEMPLATES }, (_, i) => ({
    ...saved,
    id: `tpl-${i}`,
  }));
  await assert.rejects(() => saveScheduledPlanTemplate({ title: "Overflow", text: "x" }), /capacity/);
});

test("templates tab supports standalone creation, isolated plan launch, in-dialog save, and historical save", async () => {
  const h = harness(SettingsScheduledMessagesPanel);
  assert.equal(
    h.nodes().filter((n) => n.props["aria-label"]?.startsWith("settingsScheduled.filter.")).length,
    4
  );

  // Open Templates tab and create a reusable multi-step blueprint without selecting any recipients.
  await h.click("planTemplates.tab");
  await h.click("planTemplates.create");
  assert.ok(h.nodes().some((n) => n.props.id === "plan-template-dialog-title"), "template editor dialog opens");
  const titleInput = h.nodes().find((n) => n.type === "input" && n.props.maxLength === 80);
  assert.ok(titleInput, "template title input present");
  titleInput.props.onChange({ target: { value: "VIP Follow-up Pack" } });
  h.nodes().find((n) => n.type === "textarea").props.onChange({ target: { value: "Hi {{name}}, checking in!" } });
  h.render();
  await h.click("planQueue.addStep");
  const stepTextarea = h.nodes().find((n) => n.props["aria-label"] === 'planQueue.stepText{"number":2}');
  stepTextarea.props.onChange({ target: { value: "Here is our price list." } });
  h.render();
  await h.submit();

  assert.equal(h.state.settings.scheduledPlanTemplates.length, 1);
  assert.equal(h.state.settings.scheduledPlanTemplates[0].steps.length, 1);
  assert.equal(h.state.settings.scheduledPlans.length, 0);

  // Launch ScheduledPlanDialog from the template and ensure editing copy never mutates the template.
  await h.click("planTemplates.use");
  assert.ok(h.nodes().some((n) => n.props.id === "scheduled-plan-title"), "ScheduledPlanDialog opens with selected template");
  const planTextarea = h.nodes().find((n) => n.type === "textarea");
  assert.equal(planTextarea.props.value, "Hi {{name}}, checking in!");
  planTextarea.props.onChange({ target: { value: "One-off customized copy" } });
  const targetCheckbox = h.nodes().find((n) => n.type === "input" && n.props.type === "checkbox" && n.props.className === "mt-1");
  assert.ok(targetCheckbox, "target checkbox present");
  targetCheckbox.props.onChange({ target: { checked: true } });
  h.render();
  await h.click("planQueue.queueNow");
  await h.submit();
  await h.submit();

  assert.equal(h.state.settings.scheduledPlans.length, 1);
  assert.equal(h.state.settings.scheduledPlans[0].text, "One-off customized copy");
  assert.equal(
    h.state.settings.scheduledPlanTemplates[0].text,
    "Hi {{name}}, checking in!",
    "editing and queueing a plan must never overwrite the template"
  );

  // Verify footer "Save as template" inside ScheduledPlanDialog saves the current form draft.
  await h.click("planQueue.create");
  h.nodes().find((n) => n.type === "textarea").props.onChange({ target: { value: "Quick ad-hoc promo" } });
  h.render();
  await h.click("planTemplates.saveAs");
  assert.equal(h.state.settings.scheduledPlanTemplates.length, 2);
  await h.click("common.close");

  // Save a permanent template from a finished historical plan, then verify it survives deleting the plan.
  h.state.settings.scheduledPlans = [
    {
      id: "hist-1",
      title: "Historical Campaign",
      text: "Old winning copy",
      media,
      steps: [{ text: "Step 2 old", gapSec: 40 }],
      gapSec: 30,
      dueAt: new Date(Date.now() - 60_000).toISOString(),
      createdAt: new Date().toISOString(),
      timeZone: "UTC",
      status: "done",
      items: [],
    },
  ];
  await h.click("settingsScheduled.filter.history");
  await h.click("planTemplates.saveFromPlan");
  assert.equal(h.state.settings.scheduledPlanTemplates.length, 3);
  h.state.settings.scheduledPlans = [];
  assert.equal(h.state.settings.scheduledPlanTemplates.some((t) => t.title === "Historical Campaign"), true);
});

test("backup export and restore preserve scheduledPlanTemplates across reloads", () => {
  const state = fixture();
  state.settings.scheduledPlanTemplates = [
    {
      id: "bak-1",
      title: "Backup Template",
      category: "VIP",
      text: "Hello VIP",
      media,
      steps: [{ text: "Follow-up", gapSec: 45 }],
      gapSec: 30,
      createdAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:30:00.000Z",
    },
  ];
  const safe = buildSettingsSafe(state.settings);
  assert.equal(safe.scheduledPlanTemplates.length, 1);

  const parsed = parseBackupJson({
    version: 1,
    exportedAt: "2026-12-07T09:00:00.000Z",
    phones: [],
    contacts: [{ id: "c1", name: "Alice" }],
    chats: [],
    messages: [
      { id: "m1", chatId: "chat-1", contactId: "c1", accountId: "a", direction: "in", body: "hi", timestamp: new Date().toISOString() },
    ],
    followUps: [],
    settingsSafe: safe,
  });
  const merged = normalizeLoadedSettings(parsed.settingsSafe);
  assert.equal(merged.scheduledPlanTemplates.length, 1);
  assert.equal(merged.scheduledPlanTemplates[0].category, "VIP");
  assert.equal(merged.scheduledPlanTemplates[0].steps.length, 1);
});
