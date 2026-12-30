import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const WORKFLOW = "windows-rolling-exe.yml";
const ARTIFACT_NAME = "codev-windows-exe";
const DEFAULT_REPO = "Martialbing/Codev";

const USAGE = `用法：node scripts/roll-from-gh.mjs [选项]

  --trigger     先在 GitHub Actions 触发一次新构建并等待完成
  --branch <b>  配合 --trigger 指定远端分支（默认当前分支）
  --repo <r>    指定 GitHub 仓库（默认 ${DEFAULT_REPO}）
  --restart     替换后结束并重新打开正在运行的 Codev
  --no-launch   只下载和替换，不启动窗口
  -h, --help    显示本帮助
`;

const args = process.argv.slice(2);
let trigger = false;
let restart = false;
let noLaunch = false;
let repo = process.env.CODEV_GH_REPO || DEFAULT_REPO;
let branch = "";

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "-h" || arg === "--help") {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === "--trigger") {
    trigger = true;
  } else if (arg === "--restart") {
    restart = true;
  } else if (arg === "--no-launch") {
    noLaunch = true;
  } else if (arg === "--repo" && args[i + 1]) {
    repo = args[++i];
  } else if (arg === "--branch" && args[i + 1]) {
    branch = args[++i];
  } else {
    console.error(`[Codev gh-roll] 未知参数: ${arg}\n\n${USAGE}`);
    process.exit(1);
  }
}

function fail(message) {
  console.error(`\n[Codev gh-roll] 停止：${message}`);
  process.exit(1);
}

function step(message) {
  console.log(`[Codev gh-roll] ${message}`);
}

function runGh(ghArgs, inherit = false) {
  const res = spawnSync("gh", ghArgs, {
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
  });
  if (res.error) fail(`无法执行 gh：${res.error.message}`);
  return res;
}

function resolveTargetExe() {
  if (process.env.CODEV_ROLL_TARGET) return path.resolve(process.env.CODEV_ROLL_TARGET);
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Codev", "codev.exe");
  }
  fail("仅支持 Windows 或通过 CODEV_ROLL_TARGET 指定目标路径。");
}

function runningInstances(exe) {
  const script = `Get-CimInstance Win32_Process -Filter "Name='${path.basename(exe)}'" | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`;
  const res = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  if (res.status !== 0) return [];
  const targetLower = path.resolve(exe).toLowerCase();
  return (res.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const sep = l.indexOf("|");
      return { pid: Number(l.slice(0, sep)), exe: l.slice(sep + 1) };
    })
    .filter((item) => Number.isInteger(item.pid) && item.pid > 0 && item.exe && path.resolve(item.exe).toLowerCase() === targetLower);
}

function stopInstances(instances) {
  for (const item of instances) {
    spawnSync("taskkill", ["/PID", String(item.pid), "/T", "/F"], { encoding: "utf8" });
  }
}

const target = resolveTargetExe();
if (!existsSync(target)) {
  fail(`找不到已安装的 Codev：${target}`);
}

if (trigger) {
  if (!branch) {
    const br = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
    branch = (br.stdout || "").trim() || "integration/twork-agent-host";
  }
  step(`触发 ${repo} 的 ${WORKFLOW}（分支 ${branch}）...`);
  const trig = runGh(["workflow", "run", WORKFLOW, "-R", repo, "--ref", branch], true);
  if (trig.status !== 0) fail("触发 workflow 失败。");
  // 等待 GitHub 创建 run 记录
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  const list = runGh([
    "run", "list", "-R", repo, "--workflow", WORKFLOW, "--branch", branch, "--limit", "1", "--json", "databaseId,status",
  ]);
  if (list.status !== 0) fail(`查询 run 失败：${list.stderr}`);
  const runs = JSON.parse(list.stdout || "[]");
  if (!runs.length) fail("未找到刚触发的 workflow run。");
  const runId = String(runs[0].databaseId);
  step(`等待云端构建完成（run #${runId}）...`);
  const watch = runGh(["run", "watch", runId, "-R", repo, "--exit-status"], true);
  if (watch.status !== 0) fail(`云端构建未成功（run #${runId}）。`);
}

step(`查找 ${repo} 最近一次成功的云端构建...`);
const listRes = runGh([
  "run", "list", "-R", repo, "--workflow", WORKFLOW, "--status", "success", "--limit", "1",
  "--json", "databaseId,headSha,createdAt,displayTitle",
]);
if (listRes.status !== 0) fail(`获取构建列表失败：${listRes.stderr}`);
const runs = JSON.parse(listRes.stdout || "[]");
if (!runs.length) fail(`尚未找到 ${WORKFLOW} 的成功构建记录，可先加 --trigger 触发一次。`);

const latest = runs[0];
const runId = String(latest.databaseId);
step(`下载产物 run #${runId}（${latest.headSha?.slice(0, 7) || ""} · ${latest.createdAt}）...`);

const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codev-gh-roll-"));
try {
  const dl = runGh(["run", "download", runId, "-R", repo, "-n", ARTIFACT_NAME, "-D", tmpDir], true);
  if (dl.status !== 0) fail("下载 Artifact 失败。");
  const downloadedExe = path.join(tmpDir, "codev.exe");
  if (!existsSync(downloadedExe)) fail(`Artifact 中未找到 codev.exe（${downloadedExe}）。`);

  const rollbackBackup = target + ".bak";
  try { copyFileSync(target, rollbackBackup); } catch {}
  const dir = path.dirname(target);
  const baseName = path.basename(target);
  for (const name of (spawnSync("cmd", ["/c", "dir", "/b", `${baseName}.old*`], { cwd: dir, encoding: "utf8" }).stdout || "").split(/\r?\n/)) {
    const trimmed = name.trim();
    if (trimmed) {
      try { rmSync(path.join(dir, trimmed), { force: true }); } catch {}
    }
  }
  let backup = target + ".old";
  if (existsSync(backup)) {
    backup = `${target}.old.${Date.now()}`;
  }
  const running = runningInstances(target);
  if (running.length && restart) {
    step(`结束正在运行的 Codev（PID ${running.map((r) => r.pid).join("、")}）...`);
    stopInstances(running);
  }
  if (runningInstances(target).length) {
    renameSync(target, backup);
    step(`Codev 正在运行：旧文件已改名为 ${path.basename(backup)}，当前窗口还是旧构建。`);
  }
  copyFileSync(downloadedExe, target);
  try { rmSync(backup, { force: true }); } catch {}
  step(`已保留回滚备份：${path.basename(rollbackBackup)}`);

  const stillRunning = runningInstances(target);
  if (stillRunning.length) {
    step(`已替换为云端构建 #${runId}；关掉当前窗口再打开就是新版，或加 --restart 重启。`);
  } else if (noLaunch) {
    step(`已替换为云端构建 #${runId}（未启动窗口）：${target}`);
  } else {
    step(`已替换为云端构建 #${runId}，正在启动 ${target}`);
    spawn(target, [], { cwd: path.dirname(target), detached: true, stdio: "ignore" }).unref();
  }
} finally {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
