import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const built = await build({
  stdin: {
    contents: `
      export * from './src/store/accountScope.ts';
      export { normalizeLoadedSettings } from './src/store/settingsDefaults.ts';
      export {
        ensureAccounts,
        pruneGhostDefaultAccounts,
        healSingleSessionOwnership,
      } from './src/lib/accounts.ts';
    `,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  alias: {
    "@": fileURLToPath(new URL("../src", import.meta.url)),
  },
});

const mod = await import(
  "data:text/javascript;base64," +
    Buffer.from(built.outputFiles[0].text).toString("base64")
);

const {
  hasDedicatedDefaultAccountSlot,
  accountIdsInSameBucket,
  contactInView,
  chatInView,
  folderVisibleInAccountView,
  removeAccountScopedFolders,
  pruneGhostDefaultAccounts,
  healSingleSessionOwnership,
  normalizeLoadedSettings,
} = mod;

test("dedicated wa-default slot stays strictly isolated from other live accounts", () => {
  const accounts = [{ id: "wa-default" }, { id: "wa-2" }];
  const hasDefault = hasDedicatedDefaultAccountSlot(accounts);
  assert.equal(hasDefault, true);

  // Even when wa-2 is live, wa-default and wa-2 must never share a bucket.
  assert.deepEqual([...accountIdsInSameBucket("wa-2", "wa-2", hasDefault)], ["wa-2"]);
  assert.deepEqual(
    [...accountIdsInSameBucket("wa-default", "wa-2", hasDefault)],
    ["wa-default"]
  );

  const defaultScope = { type: "account", accountId: "wa-default" };
  const secondScope = { type: "account", accountId: "wa-2" };
  const allScope = { type: "all" };

  // Viewing wa-2 while wa-2 is live must hide wa-default folders.
  assert.equal(
    folderVisibleInAccountView({
      scope: defaultScope,
      viewMode: { type: "account", accountId: "wa-2" },
      dataAccountId: "wa-2",
    }),
    false
  );
  assert.equal(
    folderVisibleInAccountView({
      scope: secondScope,
      viewMode: { type: "account", accountId: "wa-2" },
      dataAccountId: "wa-2",
    }),
    true
  );

  // Viewing disconnected wa-default while wa-2 is live must hide wa-2 folders.
  assert.equal(
    folderVisibleInAccountView({
      scope: secondScope,
      viewMode: { type: "account", accountId: "wa-default" },
      dataAccountId: "wa-2",
    }),
    false
  );
  assert.equal(
    folderVisibleInAccountView({
      scope: defaultScope,
      viewMode: { type: "account", accountId: "wa-default" },
      dataAccountId: "wa-2",
    }),
    true
  );

  // Pure cross-account folders stay hidden in single-account views, visible in "all" view.
  assert.equal(
    folderVisibleInAccountView({
      scope: allScope,
      viewMode: { type: "account", accountId: "wa-2" },
      dataAccountId: "wa-2",
    }),
    false
  );
  assert.equal(
    folderVisibleInAccountView({
      scope: defaultScope,
      viewMode: { type: "all" },
      dataAccountId: "wa-2",
    }),
    true
  );
  assert.equal(
    folderVisibleInAccountView({
      scope: allScope,
      viewMode: { type: "all" },
      dataAccountId: "wa-2",
    }),
    true
  );

  // Lead-inbox tree folders remain visible across single-account views as designed.
  assert.equal(
    folderVisibleInAccountView({
      scope: allScope,
      viewMode: { type: "account", accountId: "wa-2" },
      dataAccountId: "wa-2",
      isLeadTree: true,
    }),
    true
  );

  // Chats and contacts follow the same strict isolation when wa-default exists.
  const defaultChat = { id: "c-def", accountId: "wa-default", contactId: "k-def" };
  const secondChat = { id: "c-2", accountId: "wa-2", contactId: "k-2" };
  const defaultContact = { id: "k-def", accountId: "wa-default" };
  const secondContact = { id: "k-2", accountId: "wa-2" };

  assert.equal(
    chatInView(defaultChat, { type: "account", accountId: "wa-2" }, "wa-2", "wa-2", hasDefault),
    false
  );
  assert.equal(
    chatInView(
      secondChat,
      { type: "account", accountId: "wa-default" },
      "wa-2",
      "wa-2",
      hasDefault
    ),
    false
  );
  assert.equal(
    contactInView(
      defaultContact,
      { type: "account", accountId: "wa-2" },
      "wa-2",
      "wa-2",
      hasDefault
    ),
    false
  );
  assert.equal(
    contactInView(
      secondContact,
      { type: "account", accountId: "wa-default" },
      "wa-2",
      "wa-2",
      hasDefault
    ),
    false
  );
});

test("legacy wa-default folders can follow a sole replacement account", () => {
  const legacyDefaultScope = { type: "account", accountId: "wa-default" };
  assert.equal(
    folderVisibleInAccountView({
      scope: legacyDefaultScope,
      viewMode: { type: "account", accountId: "wa-2" },
      dataAccountId: "wa-2",
      allowLegacyDefaultAlias: true,
    }),
    true
  );
  assert.equal(
    folderVisibleInAccountView({
      scope: legacyDefaultScope,
      viewMode: { type: "account", accountId: "wa-2" },
      dataAccountId: "wa-2",
    }),
    false
  );
});

test("removeAccountScopedFolders removes deleted account folders/clones and clears parent links", () => {
  const folders = [
    { id: "__lead_inbox__", systemType: "leadInbox", scope: { type: "all" } },
    { id: "f-del-root", scope: { type: "account", accountId: "wa-deleted" } },
    {
      id: "f-del-child",
      parentId: "f-del-root",
      scope: { type: "account", accountId: "wa-deleted" },
    },
    {
      id: "f-dangling-parent",
      parentId: "f-del-root",
      scope: { type: "account", accountId: "wa-keep" },
    },
    { id: "f-all", scope: { type: "all" } },
  ];
  const clones = [
    { id: "cl-1", folderId: "f-del-root", sourceChatId: "chat-1" },
    { id: "cl-2", folderId: "f-dangling-parent", sourceChatId: "chat-2" },
    { id: "cl-3", folderId: "f-all", sourceChatId: "chat-3" },
  ];

  const res = removeAccountScopedFolders(folders, clones, "wa-deleted");
  assert.equal(res.removedCount, 2);
  assert.deepEqual(
    res.chatFolders.map((f) => ({ id: f.id, parentId: f.parentId })),
    [
      { id: "__lead_inbox__", parentId: undefined },
      { id: "f-dangling-parent", parentId: undefined },
      { id: "f-all", parentId: undefined },
    ]
  );
  assert.deepEqual(
    res.chatFolderClones.map((c) => c.id),
    ["cl-2", "cl-3"]
  );
});

test("healSingleSessionOwnership never adopts deleted-account or ambiguous multi-account folders", () => {
  // Deleted-account folder and multi-account orphaned wa-default folder must not move into wa-live.
  const multi = healSingleSessionOwnership({
    contacts: [],
    chats: [],
    folders: [
      { id: "f-removed", scope: { type: "account", accountId: "wa-removed" } },
      { id: "f-orphan-default", scope: { type: "account", accountId: "wa-default" } },
      { id: "f-unowned" },
      { id: "f-all", scope: { type: "all" } },
    ],
    accounts: [{ id: "wa-live" }, { id: "wa-other" }],
    liveAccountId: "wa-live",
    activeAccountId: "wa-live",
  });

  assert.deepEqual(multi.folders.find((f) => f.id === "f-removed").scope, {
    type: "account",
    accountId: "wa-removed",
  });
  assert.deepEqual(multi.folders.find((f) => f.id === "f-orphan-default").scope, {
    type: "account",
    accountId: "wa-default",
  });
  assert.deepEqual(multi.folders.find((f) => f.id === "f-unowned").scope, {
    type: "account",
    accountId: "wa-live",
  });
  assert.deepEqual(multi.folders.find((f) => f.id === "f-all").scope, {
    type: "all",
  });

  // Single-account legacy migration still migrates wa-default folders into the sole real slot.
  const single = healSingleSessionOwnership({
    contacts: [],
    chats: [],
    folders: [
      { id: "f-legacy-default", scope: { type: "account", accountId: "wa-default" } },
      { id: "f-unowned" },
    ],
    accounts: [{ id: "wa-live" }],
    liveAccountId: "wa-live",
    activeAccountId: "wa-live",
  });

  assert.deepEqual(single.folders.find((f) => f.id === "f-legacy-default").scope, {
    type: "account",
    accountId: "wa-live",
  });
  assert.deepEqual(single.folders.find((f) => f.id === "f-unowned").scope, {
    type: "account",
    accountId: "wa-live",
  });
});

test("pruneGhostDefaultAccounts keeps disconnected wa-default slots that still own a phone", () => {
  const accountsWithPhone = [
    {
      id: "wa-default",
      label: "WhatsApp",
      status: "disconnected",
      phoneE164: "+12025550101",
    },
    { id: "wa-2", label: "Account 2", status: "connected", userName: "Two" },
  ];
  const keptByPhone = pruneGhostDefaultAccounts(accountsWithPhone, {
    preferKeepId: "wa-2",
  });
  assert.equal(
    keptByPhone.some((a) => a.id === "wa-default"),
    true
  );

  const accountsWithHistoryPhone = [
    {
      id: "wa-default",
      label: "WhatsApp",
      status: "disconnected",
      historyPhoneE164: "+12025550102",
    },
    { id: "wa-2", label: "Account 2", status: "connected", userName: "Two" },
  ];
  const keptByHistory = pruneGhostDefaultAccounts(accountsWithHistoryPhone, {
    preferKeepId: "wa-2",
  });
  assert.equal(
    keptByHistory.some((a) => a.id === "wa-default"),
    true
  );

  const emptyGhost = [
    { id: "wa-default", label: "WhatsApp", status: "disconnected" },
    { id: "wa-2", label: "Account 2", status: "connected", userName: "Two" },
  ];
  const pruned = pruneGhostDefaultAccounts(emptyGhost, { preferKeepId: "wa-2" });
  assert.equal(
    pruned.some((a) => a.id === "wa-default"),
    false
  );
  const keptByFolder = pruneGhostDefaultAccounts(emptyGhost, {
    preferKeepId: "wa-2",
    folders: [{ scope: { type: "account", accountId: "wa-default" } }],
  });
  assert.equal(keptByFolder.some((a) => a.id === "wa-default"), true);
});

test("loading settings detaches a folder from a foreign parent and keeps its members and child tree", () => {
  const scopeA = { type: "account", accountId: "wa-a" };
  const scopeB = { type: "account", accountId: "wa-b" };
  const settings = normalizeLoadedSettings({
    chatFolders: [
      { id: "foreign", scope: scopeB },
      { id: "misplaced", scope: scopeA, parentId: "foreign", chatIds: ["a-chat"] },
      { id: "child", scope: scopeA, parentId: "misplaced" },
    ],
    chatFolderClones: [{ id: "copy", folderId: "misplaced", sourceChatId: "a-copy" }],
  });
  const byId = new Map(settings.chatFolders.map(folder => [folder.id, folder]));
  assert.equal(byId.get("misplaced").parentId, undefined);
  assert.deepEqual(byId.get("misplaced").scope, scopeA);
  assert.deepEqual(byId.get("misplaced").chatIds, ["a-chat"]);
  assert.equal(byId.get("child").parentId, "misplaced");
  assert.equal(settings.chatFolderClones[0].folderId, "misplaced");
});
