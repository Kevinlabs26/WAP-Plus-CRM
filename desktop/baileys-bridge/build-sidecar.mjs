import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const targets = {
  "win32-x64": "x86_64-pc-windows-msvc.exe",
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
};
const target = targets[`${process.platform}-${process.arch}`];
if (!target) throw new Error("Run the Baileys sidecar build with native Bun on a supported Windows or macOS target.");

const bridgeDir = fileURLToPath(new URL(".", import.meta.url));
const output = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(bridgeDir, "../src-tauri/binaries", `wap-plus-baileys-${target}`);
const require = createRequire(import.meta.url);
const requireFromBaileys = createRequire(require.resolve("baileys"));
const wasm = join(dirname(requireFromBaileys.resolve("baileys-core")), "wasm");

// The core reads both variants from ./wasm at startup, so the standalone
// executable has to embed the directory under that same name.
mkdirSync(dirname(output), { recursive: true });
const result = spawnSync(process.execPath, [
  "build", "--compile", "--asset", wasm, "--outfile", output, "index.mjs",
], { cwd: bridgeDir, stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
