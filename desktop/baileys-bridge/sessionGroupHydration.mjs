import { isHumanName } from "./jidUtils.mjs";

async function hydrateAllParticipatingGroups(sock, upsertWaGroup, syncDbg, force) {
  if (typeof sock.groupFetchAllParticipating !== "function") {
    return { checked: 0, updated: 0 };
  }
  let updated = 0;
  let checked = 0;
  try {
    const participatingMap = await sock.groupFetchAllParticipating();
    const groupList = participatingMap && typeof participatingMap === "object"
      ? Object.values(participatingMap)
      : [];
    checked = groupList.length;
    for (const groupItem of groupList) {
      if (upsertWaGroup(groupItem)) updated += 1;
    }
    syncDbg("hydrateGroupSubjects fetchAll", { force, groups: groupList.length, updated });
  } catch (error) {
    syncDbg("hydrateGroupSubjects fetchAll error", { err: String(error) });
  }
  return { checked, updated };
}

async function hydrateMissingGroupSubjects(sock, contacts, upsertWaGroup, limit, force) {
  const groupIds = [...contacts.keys()].filter((jid) => String(jid).endsWith("@g.us"));
  let updated = 0;
  for (const groupId of groupIds.slice(0, limit)) {
    const existingContact = contacts.get(groupId);
    if (existingContact?.displayName && isHumanName(existingContact.displayName)) continue;
    try {
      const groupMeta = await sock.groupMetadata(groupId);
      if (upsertWaGroup(groupMeta)) updated += 1;
    } catch {
      /* ignore unauthorized or exited group */
    }
    await new Promise((resolve) => setTimeout(resolve, force ? 80 : 120));
  }
  return { totalIds: groupIds.length, updated };
}

/**
 * Hydrate WhatsApp group subjects and schedule contact delta publication when changed.
 */
export async function hydrateSessionGroupSubjects(opts, deps) {
  const force = Boolean(opts?.force);
  const limit = Math.max(1, Number(opts?.limit) || 200);
  const { contacts, upsertWaGroup, getSocket, getConnection, snapshot, invokeScheduleContactsPush, push, syncDbg } = deps;
  const sock = getSocket();
  if (!sock || getConnection() !== "connected") {
    syncDbg("hydrateGroupSubjects skip", { reason: "not_connected", force });
    return { checked: 0, updated: 0 };
  }
  try {
    const fetchAllStats = await hydrateAllParticipatingGroups(sock, upsertWaGroup, syncDbg, force);
    const perGroupStats = await hydrateMissingGroupSubjects(sock, contacts, upsertWaGroup, limit, force);
    const checkedCount = Math.max(fetchAllStats.checked, perGroupStats.totalIds);
    const updatedCount = fetchAllStats.updated + perGroupStats.updated;
    if (updatedCount > 0) {
      if (!invokeScheduleContactsPush()) {
        const snap = snapshot();
        if (snap.contacts.length) {
          push("contacts.sync", {
            items: snap.contacts,
            source: force ? "groups.manual" : "groups.hydrate",
          });
        }
      }
    }
    syncDbg("hydrateGroupSubjects", {
      force,
      checked: checkedCount,
      updated: updatedCount,
      perMeta: perGroupStats.updated,
    });
    return { checked: checkedCount, updated: updatedCount };
  } catch (error) {
    syncDbg("hydrateGroupSubjects error", { err: String(error) });
    return { checked: 0, updated: 0, error: String(error) };
  }
}
