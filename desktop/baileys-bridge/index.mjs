import pino from "pino";
import { createAccountSession } from "./accountSession.mjs";
import { startBaileysHttpServer } from "./httpServer.mjs";
import { startMultiSessionServer } from "./multiSessionServer.mjs";
import { createWhatsAppWebVersionResolver } from "./whatsappWebVersion.mjs";

function watchParentProcess(parentPid) {
  if (!(parentPid > 0)) return;
  const watchTimer = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      process.exit(0);
    }
  }, 2000);
  watchTimer.unref();
}

const parentPid = Number(process.env.WAP_PARENT_PID || 0);
watchParentProcess(parentPid);

const port = Number(process.env.WAP_BAILEYS_PORT || 17891);
const token = process.env.WAP_BAILEYS_TOKEN || "";
const poolMode = process.env.WAP_BAILEYS_POOL_MODE === "1";
const syncDebugOn =
  process.env.WAP_SYNC_DEBUG === "1" ||
  process.env.WAP_BAILEYS_LOG === "info" ||
  process.env.WAP_BAILEYS_LOG === "debug";

const logger = pino({
  level: process.env.WAP_BAILEYS_LOG || (syncDebugOn ? "info" : "silent"),
});
const whatsAppWebVersion = createWhatsAppWebVersionResolver();

function installShutdownHooks(disposeFn) {
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.resolve(disposeFn()).finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (poolMode) {
  delete process.env.WAP_SYNC_KEY_HEX;
  const authRoot = String(process.env.WAP_BAILEYS_AUTH_ROOT || "").trim();
  const poolHost = await startMultiSessionServer({
    port,
    token,
    logger,
    authRoot,
    createSession: ({ accountId, authDir, spoolKeyHex }) =>
      createAccountSession({
        accountId,
        authDir,
        spoolKeyHex,
        token,
        port,
        logger,
        syncDebugOn,
        whatsAppWebVersion,
      }),
  });
  installShutdownHooks(() => poolHost.disposeAll());
  console.log(`[wap-baileys-pool] listening on http://127.0.0.1:${poolHost.port}`);
} else {
  const authDir = process.env.WAP_BAILEYS_AUTH_DIR || "./baileys-auth";
  const accountId = String(process.env.WAP_BAILEYS_ACCOUNT_ID || "baileys").trim() || "baileys";
  const spoolKeyHex = process.env.WAP_SYNC_KEY_HEX || "";
  delete process.env.WAP_SYNC_KEY_HEX;
  const session = await createAccountSession({
    accountId,
    authDir,
    spoolKeyHex,
    token,
    port,
    logger,
    syncDebugOn,
    whatsAppWebVersion,
  });
  installShutdownHooks(() => session.dispose());
  startBaileysHttpServer(port, session.getHttpDeps);
}
