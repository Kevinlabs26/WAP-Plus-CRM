import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const dir = dirname(fileURLToPath(import.meta.url));
const result = buildSync({
  entryPoints: [join(dir, "../src/components/layout/chatSidebarUtils.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  alias: { "@": join(dir, "../src") },
  loader: { ".ts": "ts", ".tsx": "tsx" },
  write: false,
});
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
);

test("a cold chat shows its last message receipt before it is opened", () => {
  const sentAt = "2026-12-03T20:25:00.000Z";
  const chat = { id: "c", accountId: "wa-a", updatedAt: "2026-12-03T20:30:00Z", lastMessage: "old preview", lastMessageDirection: "out" };
  const coldStatus = preview => mod.buildChatActivityMapsFromPreviews([preview], undefined, {}).lastDeliveryStatusByChat.get(chat.id);
  const receipt = { messageId: "m", sentAt, body: "hello", status: "delivered",
    previewUpdatedAt: chat.updatedAt, previewBody: chat.lastMessage };
  assert.equal(coldStatus({ ...chat, lastMessageReceipt: receipt }), "delivered");
  assert.equal(coldStatus({ ...chat, lastMessageReceipt: { ...receipt, status: "read" } }), "read");
  assert.equal(coldStatus({ ...chat, lastMessageReceipt: receipt, lastMessage: "new reply" }), undefined);
  const older = { id: "old", chatId: "c", accountId: "wa-a", direction: "in", body: "older", sentAt: "2026-12-03T20:24:00.000Z" };
  const withOlderHistory = mod.buildChatActivityMapsFromPreviews([{ ...chat, lastMessageReceipt: receipt }], undefined, { c: [older] });
  assert.equal(withOlderHistory.lastBodyByChat.get(chat.id), "hello");
  assert.equal(withOlderHistory.lastDeliveryStatusByChat.get(chat.id), "delivered");
});

test("sidebar activity includes sent campaigns and schedules but excludes system notices", () => {
  for (const systemKind of ['broadcast_campaign', 'scheduled_message', 'scheduled_plan']) {
    const message = { id: 'sent', chatId: 'chat', direction: 'out', body: 'sent text',
      sentAt: '2026-11-15T10:00:00Z', systemKind };
    const maps = mod.buildChatActivityMaps([message,
      { ...message, id: 'notice', body: 'notice', sentAt: '2026-11-15T11:00:00Z', systemKind: 'group_join' },
      { ...message, id: 'system', body: 'system', sentAt: '2026-11-15T12:00:00Z', mediaType: 'system' },
    ]);
    assert.equal(maps.lastBodyByChat.get('chat'), 'sent text');
  }
});

test("sidebar chat filtering reuses the supplied contact index", () => {
  const contact = {
    id: "c1",
    name: "Alice",
    phone: "+237600000001",
    tags: [],
    stage: "new",
    accountId: "wa-a",
  };
  const contacts = new Proxy([contact], {
    get(target, key, receiver) {
      if (key === "map" || key === Symbol.iterator) {
        throw new Error("contacts index was rebuilt");
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const result = mod.filterAndSortSidebarChats({
    chats: [
      {
        id: "chat-1",
        contactId: "c1",
        contactName: "Alice",
        lastMessage: "hello",
        unread: 0,
        updatedAt: "2026-08-12T12:00:00.000Z",
        accountId: "wa-a",
      },
    ],
    contacts,
    contactById: new Map([[contact.id, contact]]),
    query: "",
    showArchived: false,
    selfName: "",
    accountView: { type: "account", accountId: "wa-a" },
    fallbackAccountId: "wa-a",
    liveAccountId: "wa-a",
  });

  assert.equal(result.filteredChats.length, 1);
  assert.equal(result.filteredChats[0].id, "chat-1");
});

test("sidebar search matches formatted phone numbers", () => {
  const contact = {
    id: "phone-contact",
    name: "Unknown contact",
    phone: "+237 600 000 001",
    tags: [],
    stage: "new",
  };
  const byPhone = mod.filterSidebarContacts([contact], "600000001", "");
  assert.equal(byPhone.length, 1);

  const chats = mod.filterAndSortSidebarChats({
    chats: [{
      id: "phone-chat",
      contactId: contact.id,
      contactName: contact.name,
      lastMessage: "hello",
      unread: 0,
      updatedAt: "2026-09-21T10:00:00.000Z",
    }],
    contacts: [contact],
    contactById: new Map([[contact.id, contact]]),
    query: "+237600000001",
    showArchived: false,
    selfName: "",
  });
  assert.equal(chats.filteredChats.length, 1);
});

test("sidebar preview uses the newest indexed message instead of stale chat preview", () => {
  const result = mod.filterAndSortSidebarChats({
    chats: [
      {
        id: "chat-1",
        contactId: "c1",
        contactName: "Alice",
        lastMessage: "old preview",
        unread: 0,
        updatedAt: "2026-08-12T12:00:00.000Z",
      },
    ],
    contacts: [{ id: "c1", name: "Alice", phone: "" }],
    query: "",
    showArchived: false,
    selfName: "",
    messages: [
      {
        id: "m-1",
        chatId: "chat-1",
        body: "new message",
        sentAt: "2026-08-15T12:00:00.000Z",
        direction: "in",
      },
    ],
  });

  assert.equal(result.lastBodyByChat.get("chat-1"), "new message");
});

test("sidebar reuses untouched message buckets and refreshes on owner changes", () => {
  const chat = (id, accountId) => ({ id, accountId });
  const message = (id, chatId, accountId, sentAt) => ({ id, chatId, accountId, sentAt, body: id, direction: "in" });
  let scans = 0;
  const a = new Proxy([
    message("a-one", "a", "wa-a", "2026-11-01T00:00:00Z"),
    message("a-two", "a", "wa-b", "2026-11-02T00:00:00Z"),
    message("misfiled", "b", "wa-a", "2026-11-03T00:00:00Z"),
  ], { get(target, key, receiver) {
    if (key === Symbol.iterator) scans++;
    return Reflect.get(target, key, receiver);
  } });
  const read = (owner, b) => mod.buildChatActivityMapsFromPreviews([chat("a", owner), chat("b", "wa-b")], undefined, { a, b });
  assert.equal(read("wa-a", []).lastBodyByChat.get("a"), "a-one");
  assert.equal(read("wa-a", [message("new", "b", "wa-b", "2026-11-03T00:00:00Z")]).lastBodyByChat.get("b"), "new");
  assert.equal(scans, 1);
  assert.equal(read("wa-b", []).lastBodyByChat.get("a"), "a-two");
  assert.equal(scans, 2);
});

test("sidebar preview ignores a newer message from another account", () => {
  const result = mod.filterAndSortSidebarChats({
    chats: [{
      id: "chat-1",
      contactId: "c1",
      contactName: "Alice",
      lastMessage: "account one",
      updatedAt: "2026-08-15T12:00:00.000Z",
      accountId: "wa-a",
    }],
    contacts: [{ id: "c1", name: "Alice", phone: "" }],
    query: "",
    showArchived: false,
    selfName: "",
    messages: [
      { id: "m-a", chatId: "chat-1", body: "account one", sentAt: "2026-08-15T12:00:00.000Z", direction: "in", accountId: "wa-a" },
      { id: "m-b", chatId: "chat-1", body: "account two", sentAt: "2026-08-15T12:01:00.000Z", direction: "in", accountId: "wa-b" },
    ],
  });

  assert.equal(result.lastBodyByChat.get("chat-1"), "account one");
});

test("sidebar uses the same indexed conversation time as the open chat", () => {
  const result = mod.filterAndSortSidebarChats({
    chats: [{
      id: "chat-1",
      contactId: "c1",
      contactName: "Katie",
      lastMessage: "stale sidebar preview",
      updatedAt: "2026-11-12T22:39:00.000Z",
      accountId: "wa-a",
    }],
    contacts: [{ id: "c1", name: "Katie", phone: "", accountId: "wa-a" }],
    messagesByChatId: {
      "chat-1": [{
        id: "m-1",
        chatId: "chat-1",
        body: "actual last message",
        sentAt: "2026-11-12T20:07:00.000Z",
        direction: "in",
        accountId: "wa-a",
      }],
    },
    query: "",
    showArchived: false,
    selfName: "",
  });

  assert.equal(result.lastBodyByChat.get("chat-1"), "actual last message");
  assert.equal(result.lastMsgAtByChat.get("chat-1"), "2026-11-12T20:07:00.000Z");
});

test("unread chats sort ahead of read chats", () => {
  const result = mod.filterAndSortSidebarChats({
    chats: [
      {
        id: "read-newer",
        contactId: "c-read",
        contactName: "Read newer",
        lastMessage: "new",
        unread: 0,
        updatedAt: "2026-09-02T12:00:00.000Z",
      },
      {
        id: "unread-older",
        contactId: "c-unread",
        contactName: "Unread older",
        lastMessage: "old",
        unread: 2,
        updatedAt: "2026-09-02T10:00:00.000Z",
      },
    ],
    contacts: [
      { id: "c-read", name: "Read newer", phone: "" },
      { id: "c-unread", name: "Unread older", phone: "" },
    ],
    query: "",
    showArchived: false,
    selfName: "",
    sortMode: "unread",
  });

  assert.deepEqual(
    result.filteredChats.map((chat) => chat.id),
    ["unread-older", "read-newer"]
  );
});

test("folder chats with messages stay ahead of empty chats", async () => {
  const built = buildSync({
    entryPoints: [join(dir, "../src/components/layout/buildSidebarItems.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    alias: { "@": join(dir, "../src") },
    loader: { ".ts": "ts", ".tsx": "tsx" },
    write: false,
  });
  const folderMod = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
  );
  const items = folderMod.buildSidebarItems({
    listTab: "chats",
    archivedCount: 0,
    showArchived: false,
    isAllAccountsView: false,
    filteredChats: [
      { id: "empty", contactId: "c-empty", lastMessage: "", unread: 0 },
      { id: "active", contactId: "c-active", lastMessage: "有消息", unread: 0 },
    ],
    chatFolders: [
      {
        id: "folder",
        name: "新人",
        chatIds: ["empty", "active"],
        collapsed: false,
      },
    ],
    chatFolderClones: [],
    contactById: new Map(),
    ungroupedCollapsed: false,
    query: "",
    folderDisplayName: (folder) => folder.name,
  });
  assert.deepEqual(
    items.filter((item) => item.kind === "chat").map((item) => item.chat.id),
    ["active", "empty"]
  );
});

test("search only renders folders that contain matching chats", async () => {
  const built = buildSync({
    entryPoints: [join(dir, "../src/components/layout/buildSidebarItems.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    alias: { "@": join(dir, "../src") },
    loader: { ".ts": "ts", ".tsx": "tsx" },
    write: false,
  });
  const folderMod = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
  );
  const items = folderMod.buildSidebarItems({
    listTab: "chats",
    archivedCount: 0,
    showArchived: false,
    isAllAccountsView: false,
    filteredChats: [
      { id: "match", contactId: "c-match", lastMessage: "命中", unread: 0 },
    ],
    chatFolders: [
      { id: "hit-folder", name: "命中分组", chatIds: ["match"], collapsed: true },
      { id: "empty-folder", name: "无关分组", chatIds: ["other"], collapsed: false },
    ],
    chatFolderClones: [],
    contactById: new Map(),
    ungroupedCollapsed: false,
    query: "命中",
    folderDisplayName: (folder) => folder.name,
  });

  assert.deepEqual(
    items.filter((item) => item.kind === "folder_header").map((item) => item.name),
    ["命中分组"]
  );
  assert.deepEqual(
    items.filter((item) => item.kind === "chat").map((item) => item.chat.id),
    ["match"]
  );
  assert.equal(items.some((item) => item.kind === "new_folder"), false);
});

test("all-account ungrouped chats collapse by contact phone", async () => {
  const built = buildSync({
    entryPoints: [join(dir, "../src/components/layout/buildSidebarItems.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    alias: { "@": join(dir, "../src") },
    loader: { ".ts": "ts", ".tsx": "tsx" },
    write: false,
  });
  const folderMod = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
  );
  const items = folderMod.buildSidebarItems({
    listTab: "chats",
    archivedCount: 0,
    showArchived: false,
    isAllAccountsView: true,
    filteredChats: [
      { id: "chat-a", contactId: "contact-a", accountId: "account-a", lastMessage: "A", unread: 0 },
      { id: "chat-b", contactId: "contact-b", accountId: "account-b", lastMessage: "B", unread: 1 },
    ],
    chatFolders: [{ id: "folder", name: "工作", chatIds: [], collapsed: false }],
    chatFolderClones: [],
    contactById: new Map([
      ["contact-a", { id: "contact-a", name: "同一客户", phone: "+33123456789" }],
      ["contact-b", { id: "contact-b", name: "同一客户", phone: "+33123456789" }],
    ]),
    ungroupedCollapsed: false,
    query: "",
    folderDisplayName: (folder) => folder.name,
  });

  const chats = items.filter((item) => item.kind === "chat");
  assert.equal(chats.length, 1);
  assert.deepEqual(chats[0].memberChatIds, ["chat-a", "chat-b"]);
  assert.equal(chats[0].accountCount, 2);
});

test("incoming lead date headers expose batch ids and hide collapsed dates", async () => {
  const built = buildSync({
    entryPoints: [join(dir, "../src/components/layout/buildSidebarItems.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    alias: { "@": join(dir, "../src") },
    loader: { ".ts": "ts", ".tsx": "tsx" },
    write: false,
  });
  const folderMod = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
  );
  const items = folderMod.buildSidebarItems({
    listTab: "chats",
    archivedCount: 0,
    showArchived: false,
    isAllAccountsView: true,
    filteredChats: [
      { id: "chat-a", contactId: "contact-a", accountId: "account-a", lastMessage: "A" },
      { id: "chat-b", contactId: "contact-b", accountId: "account-b", lastMessage: "B" },
      { id: "chat-c", contactId: "contact-c", accountId: "account-a", lastMessage: "C" },
    ],
    chatFolders: [],
    chatFolderClones: [],
    contactById: new Map([
      ["contact-a", { id: "contact-a", phone: "+33123456789" }],
      ["contact-b", { id: "contact-b", phone: "+33 1 23 45 67 89" }],
      ["contact-c", { id: "contact-c", phone: "+33987654321" }],
    ]),
    ungroupedCollapsed: false,
    query: "",
    folderDisplayName: (folder) => folder.name,
    leadView: true,
    leadMergeAccounts: true,
    leadDateGroupByChatId: new Map([
      ["chat-a", { id: "2026-09-21", label: "9月21日" }],
      ["chat-b", { id: "2026-09-21", label: "9月21日" }],
      ["chat-c", { id: "2026-09-20", label: "9月20日" }],
    ]),
    collapsedLeadDateIds: new Set(["2026-09-21"]),
  });

  const headers = items.filter((item) => item.kind === "lead_date_header");
  assert.equal(headers.length, 2);
  assert.deepEqual(headers[0].chatIds, ["chat-a", "chat-b"]);
  assert.equal(headers[0].total, 1);
  assert.equal(headers[0].collapsed, true);
  assert.deepEqual(
    items.filter((item) => item.kind === "chat").map((item) => item.chat.id),
    ["chat-c"]
  );
});

test("all-account contacts merge in shared folders and stay separate in account folders", async () => {
  const built = buildSync({
    entryPoints: [join(dir, "../src/components/layout/buildSidebarItems.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    alias: { "@": join(dir, "../src") },
    loader: { ".ts": "ts", ".tsx": "tsx" },
    write: false,
  });
  const folderMod = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
  );
  const args = {
    listTab: "chats",
    archivedCount: 0,
    showArchived: false,
    isAllAccountsView: true,
    filteredChats: [
      { id: "chat-a", contactId: "contact-a", accountId: "account-a", lastMessage: "A", unread: 0 },
      { id: "chat-b", contactId: "contact-b", accountId: "account-b", lastMessage: "B", unread: 1 },
    ],
    chatFolders: [
      { id: "folder-a", name: "A", chatIds: ["chat-a"], collapsed: false },
      { id: "folder-b", name: "B", chatIds: ["chat-b"], collapsed: false },
    ],
    chatFolderClones: [],
    contactById: new Map([
      ["contact-a", { id: "contact-a", name: "同一客户", phone: "+33123456789" }],
      ["contact-b", { id: "contact-b", name: "同一客户", phone: "+33 1 23 45 67 89" }],
    ]),
    ungroupedCollapsed: false,
    query: "",
    folderDisplayName: (folder) => folder.name,
  };
  const items = folderMod.buildSidebarItems(args);

  const chats = items.filter((item) => item.kind === "chat");
  assert.equal(chats.length, 1);
  assert.equal(chats[0].folderId, "folder-a");
  assert.deepEqual(chats[0].memberChatIds, ["chat-a", "chat-b"]);
  assert.equal(chats[0].accountCount, 2);

  const accountFolders = args.chatFolders.map((folder, index) => ({
    ...folder,
    scope: { type: "account", accountId: args.filteredChats[index].accountId },
  }));
  const accountRows = folderMod.buildSidebarItems({ ...args, chatFolders: accountFolders })
    .filter((item) => item.kind === "chat");
  assert.deepEqual(accountRows.map((item) => [item.folderId, item.chat.id, item.memberChatIds]), [
    ["folder-a", "chat-a", ["chat-a"]],
    ["folder-b", "chat-b", ["chat-b"]],
  ]);
  const oneFiled = folderMod.buildSidebarItems({ ...args, chatFolders: accountFolders.slice(0, 1) })
    .filter((item) => item.kind === "chat");
  assert.deepEqual(oneFiled.map((item) => [item.folderId, item.chat.id]), [
    ["folder-a", "chat-a"],
    [null, "chat-b"],
  ]);
  const mixedLegacyFolder = { ...accountFolders[0], chatIds: ["chat-a", "chat-b"] };
  const mixedLegacyRows = folderMod.buildSidebarItems({
    ...args,
    chatFolders: [mixedLegacyFolder],
    chatFolderClones: [{ id: "foreign-copy", folderId: "folder-a", sourceChatId: "chat-b" }],
  }).filter((item) => item.kind === "chat");
  assert.deepEqual(mixedLegacyRows.map((item) => [item.folderId, item.chat.id]), [
    ["folder-a", "chat-a"],
    [null, "chat-b"],
  ]);
  assert.deepEqual(mixedLegacyFolder.chatIds, ["chat-a", "chat-b"]);
});

test("group filters keep private chats and search results discoverable", () => {
  const direct = { id: "direct", contactId: "c1", contactName: "Alice" };
  const group = {
    id: "group",
    contactId: "g1",
    contactName: "Project group",
    isGroup: true,
    unread: 2,
    pinned: true,
  };
  const contactById = new Map([
    ["c1", { id: "c1", isGroup: false }],
    ["g1", { id: "g1", isGroup: true }],
  ]);

  const hidden = mod.filterGroupChats(
    [direct, group],
    contactById,
    "hidden",
    ""
  );
  assert.deepEqual(hidden.chats.map((chat) => chat.id), ["direct"]);
  assert.equal(hidden.hiddenCount, 1);

  const onlyGroups = mod.filterGroupChats(
    [direct, group],
    contactById,
    "only",
    ""
  );
  assert.deepEqual(onlyGroups.chats.map((chat) => chat.id), ["group"]);
  assert.equal(onlyGroups.hiddenCount, 1);

  for (const mode of ["unread", "pinned", "mentions"]) {
    const filtered = mod.filterGroupChats(
      [direct, group],
      contactById,
      mode,
      "",
      new Set(["group"])
    );
    assert.deepEqual(filtered.chats.map((chat) => chat.id), ["direct", "group"]);
  }

  const searching = mod.filterGroupChats(
    [direct, group],
    contactById,
    "hidden",
    "project"
  );
  assert.equal(searching.chats.length, 2);
  assert.equal(searching.hiddenCount, 0);

  assert.deepEqual(
    mod.countGroupChats([direct, group], contactById, new Set(["group"])),
    { all: 1, hidden: 1, only: 1, unread: 1, pinned: 1, mentions: 1 }
  );
});

test("mention filter only keeps chats with unread messages that mention me", () => {
  const chats = [
    { id: "mentioned", unread: 2 },
    { id: "old-mention", unread: 1 },
    { id: "read", unread: 0 },
  ];
  const incoming = (mentionedMe) => ({ direction: "in", mentionedMe });
  const ids = mod.findUnreadMentionedChatIds(chats, {
    mentioned: [incoming(false), incoming(true)],
    "old-mention": [incoming(true), incoming(false)],
    read: [incoming(true)],
  });

  assert.deepEqual([...ids], ["mentioned"]);
});
