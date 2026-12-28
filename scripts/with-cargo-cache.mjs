import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { repoRoot, resolveCargoTargetDir } from "./lib/cargo-target-dir.mjs";

const [tool, ...args] = process.argv.slice(2);
if (tool !== "tauri" && tool !== "cargo") {
  throw new Error("Usage: with-cargo-cache.mjs <tauri|cargo> [args...]");
}

/** On Windows MSVC, prefer toolchain-bundled rust-lld.exe unless disabled. */
function resolveWindowsLldLinker() {
  if (process.platform !== "win32" || process.env.CODEV_DISABLE_LLD === "1") {
    return null;
  }
  try {
    const versionInfo = execFileSync("rustc", ["-vV"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const host = versionInfo.match(/^host:\s*(\S+)/m)?.[1];
    if (!host || !host.endsWith("-pc-windows-msvc")) {
      return null;
    }
    const sysroot = execFileSync("rustc", ["--print", "sysroot"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const linkerPath = path.join(sysroot, "lib", "rustlib", host, "bin", "rust-lld.exe");
    return existsSync(linkerPath) ? { host, linkerPath } : null;
  } catch {
    return null;
  }
}

const target = resolveCargoTargetDir();
const lld = resolveWindowsLldLinker();
const env = { ...process.env, CARGO_TARGET_DIR: target };
const cargoConfigBody =
  "# 本机自动生成，不进 Git。由 scripts/with-cargo-cache.mjs 自动解析缓存目录。\n[build]\ntarget-dir = " +
  JSON.stringify(target) +
  "\n" +
  (lld
    ? `\n[target.${lld.host}]\nlinker = ${JSON.stringify(lld.linkerPath)}\n`
    : "");
for (const configDir of [
  path.join(repoRoot, ".cargo"),
  path.join(repoRoot, "src-tauri", ".cargo"),
]) {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "config.toml"), cargoConfigBody);
}
console.log("[Codev] CARGO_TARGET_DIR=" + target);
if (lld) {
  console.log("[Codev] Windows linker=rust-lld (" + lld.linkerPath + ")");
}

const require = createRequire(import.meta.url);
const command = tool === "tauri" ? process.execPath : process.platform === "win32" ? "cargo.exe" : "cargo";
const commandArgs = tool === "tauri"
  ? [path.join(path.dirname(require.resolve("@tauri-apps/cli")), "tauri.js"), ...args]
  : args;
const child = spawn(command, commandArgs, {
  cwd: repoRoot,
  env,
  stdio: "inherit",
});
child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
