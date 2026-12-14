import type { Activity, ActivityKind } from "@/types/crm";

type ActivityDeps = {
  getActivities: () => Activity[];
  setActivities: (updater: (activities: Activity[]) => Activity[]) => void;
  persist: () => void;
};

export function createActivity(contactId: string, kind: ActivityKind, title: string, detail?: string): Activity {
  return {
    id: `act-${Date.now()}-${crypto.randomUUID()}`,
    contactId,
    kind,
    title,
    detail,
    at: new Date().toISOString(),
  };
}

export function createActivityActions({
  getActivities,
  setActivities,
  persist,
}: ActivityDeps) {
  return {
    logActivity(
      contactId: string,
      kind: ActivityKind,
      title: string,
      detail?: string
    ) {
      if (!contactId) return;
      const activity = createActivity(contactId, kind, title, detail);
      setActivities((activities) => [activity, ...activities].slice(0, 2000));
      persist();
    },

    activitiesForContact(contactId: string) {
      return getActivities()
        .filter((activity) => activity.contactId === contactId)
        .sort((a, b) => b.at.localeCompare(a.at));
    },
  };
}
