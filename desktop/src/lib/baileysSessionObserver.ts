// Shared session identity resolver and login reconciliation observer for Baileys runtime and stream client.

import type { BaileysBridgeStatus } from "@shared/baileysProtocol";

export type BaileysSessionStatusLike = BaileysBridgeStatus;

export type BaileysSessionIdentity = {
  sessionAccountId: string;
  phoneE164?: string;
};

export type BaileysLoginObserver = (
  id: string,
  status: BaileysBridgeStatus,
  sessionPhones: ReadonlyMap<string, string>
) => void;

const sessionEpochByAccount = new Map<string, number>();
const sessionSignatures = new Map<string, string>();
const observedSessionPhones = new Map<string, string>();

let sessionResolver: (id: string) => BaileysSessionIdentity = (id) => ({
  sessionAccountId: id,
});
let loginObserver: BaileysLoginObserver | undefined;

export function setBaileysSessionResolver(
  resolver: (id: string) => BaileysSessionIdentity,
  observer?: BaileysLoginObserver
) {
  sessionResolver = resolver;
  loginObserver = observer;
  observedSessionPhones.clear();
}

export function resolveBaileysSessionIdentity(accountId: string): BaileysSessionIdentity {
  return sessionResolver(accountId);
}

export function getBaileysSessionEpoch(accountId: string): number {
  const identity = sessionResolver(accountId);
  const signature = `${identity.sessionAccountId}:${identity.phoneE164 || ""}`;
  const previous = sessionSignatures.get(accountId);
  if (previous !== undefined && previous !== signature) {
    sessionEpochByAccount.set(accountId, (sessionEpochByAccount.get(accountId) || 0) + 1);
  }
  sessionSignatures.set(accountId, signature);
  return sessionEpochByAccount.get(accountId) || 0;
}

export function bumpBaileysSessionEpoch(accountId: string): number {
  const next = getBaileysSessionEpoch(accountId) + 1;
  sessionEpochByAccount.set(accountId, next);
  return next;
}

export function observeBaileysSessionStatus<T extends BaileysSessionStatusLike>(
  accountId: string,
  status: T
): T {
  const epoch = getBaileysSessionEpoch(accountId);
  const sessionId = sessionResolver(accountId).sessionAccountId;
  const digits = status.user?.id?.split("@")[0]?.split(":")[0];
  if (
    digits &&
    /^\d{7,15}$/.test(digits) &&
    status.connection !== "qr" &&
    status.connection !== "logged_out"
  ) {
    observedSessionPhones.set(sessionId, `+${digits}`);
  } else {
    observedSessionPhones.delete(sessionId);
  }
  loginObserver?.(accountId, status, observedSessionPhones);
  if (epoch !== getBaileysSessionEpoch(accountId)) {
    throw Object.assign(new Error("号码已切换到对应的历史记录，请等待连接刷新"), {
      status: 409,
    });
  }
  const expected = sessionResolver(accountId).phoneE164;
  if (expected && digits && expected !== `+${digits}`) {
    throw Object.assign(
      new Error(
        `此记录属于 ${expected}，当前登录号码不一致，已停止同步和发送。请使用对应号码或新增账号。`
      ),
      { status: 409 }
    );
  }
  return status;
}
