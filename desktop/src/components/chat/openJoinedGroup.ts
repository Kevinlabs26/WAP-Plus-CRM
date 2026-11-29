import type { GroupDetails } from "@/types/crm";
import type { BridgeEvent } from "@/lib/bridge";
import type { ContactsSyncPayload } from "@shared/protocol";

type JoinedGroupDeps = {
  accountId: string;
  groupJid: string;
  group?: GroupDetails;
  source?: string;
  ingest: (events: BridgeEvent[]) => Promise<void> | void;
  findContactId: (groupJid: string, accountId: string) => string | undefined;
  openContact: (contactId: string) => void;
};

/** 将刚加入的群立即落入本地状态并打开，无需等待下一轮全量同步。 */
export async function openJoinedGroup({
  accountId,
  groupJid,
  group,
  source = "group-invite-accept",
  ingest,
  findContactId,
  openContact,
}: JoinedGroupDeps): Promise<boolean> {
  if (!groupJid || !accountId) return false;
  const payload: ContactsSyncPayload & { accountId: string } = {
    accountId,
    source,
    items: [{
      jid: groupJid,
      channelAddress: groupJid,
      phoneE164: "",
      isGroup: true,
      displayName: group?.subject || "",
      subject: group?.subject || "",
      participantCount: group?.participantCount,
      groupDesc: group?.desc,
      groupOwner: group?.owner,
      groupAnnounce: group?.announce,
      groupRestrict: group?.restrict,
      groupEphemeral: group?.ephemeralDuration,
      groupJoinApproval: group?.joinApprovalMode,
    }],
  };
  const event = { type: "contacts.sync", deviceId: accountId, accountId, payload } satisfies BridgeEvent & { accountId: string };
  await ingest([event]);
  const contactId = findContactId(groupJid, accountId);
  if (!contactId) return false;
  openContact(contactId);
  return true;
}
