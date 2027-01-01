/** Б4: настоящий Pi в отдельном tmux. Обычные ходы запрещены, провайдер отвечает только на сжатие. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { AGREEMENT, fixtureSource, withProbe, type ProbeScript, type Row } from "../test/support/offline-pi.js";

const script: ProbeScript = {
  calls: {
    1: ["create_goal", { objective: "Проверить команды цели.", agreement: AGREEMENT, self_decided: [] }],
    2: ["report_goal_progress", { action: "publish", status: "awaiting_user", phase: "Выбор", summary: "Нужно решение.", needUser: "Выберите A.", nextStep: "Учесть выбор." }],
  }, heavySteps: [], lastStep: 3,
};
mkdirSync(".runtime", { recursive: true });
const dir = mkdtempSync(resolve(".runtime/tui-check-"));
console.log(dir);
const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const probe = join(dir, "fixture.ts");
const log = join(dir, "requests.jsonl");
// При следующем открытии Pi переносит корневые JSONL профиля в хранилище сессий.
const snapshots = join(dir, "snapshots");
mkdirSync(snapshots);
writeFileSync(probe, fixtureSource(script, undefined, 2800));
writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: [], extensions: [], contextCompaction: { twin: true }, compaction: { keepRecentTokens: 100 } }));
const env = { HOME: dir, PATH: process.env.PATH, LANG: "C.UTF-8", PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PROBE_LOG: log };
const tm = (...args: string[]) => execFileSync("tmux", ["-L", basename(dir), ...args], { cwd: dir, env, encoding: "utf8" });

/** Проверяем состояние по тому же журналу, который открыт в окне. Снимки остаются для разбора. */
async function check(seed: Row[], held: boolean) {
  const name = held ? "waiting" : "paused";
  const sessions = join(dir, name);
  mkdirSync(sessions);
  const file = join(sessions, "session.jsonl");
  const encode = (rows: object[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  writeFileSync(file, encode([{ ...seed[0], cwd: dir }, ...seed.slice(1)]));
  const snapshot = async (label: string, match: RegExp) => {
    for (let i = 0; i < 80; i++) {
      await wait(150);
      const screen = tm("capture-pane", "-pt", name, "-S", "-120");
      writeFileSync(join(dir, `${name}-${label}.txt`), screen);
      assert.doesNotMatch(screen, /Extension issues|Error:|Failed to load/);
      if (!match.test(screen)) continue;
      const rows: Row[] = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(rows.filter(e => e.type === "message"), seed.filter(e => e.type === "message"));
      writeFileSync(join(snapshots, `${name}-${label}.jsonl`), encode(rows));
      return rows;
    }
    throw Error(`Не дождались ${label}: ${match}`);
  };
  const send = (...keys: string[]) => tm("send-keys", "-t", name, ...keys);
  const command = (cmd: string, match: RegExp) => { send("/" + cmd, "Enter"); return snapshot(cmd, match); };
  const status = (rows: Row[]) => rows.findLast(e => e.customType === "goal-compact-goal" && e.data?.kind === "set")?.data?.goal?.status;
  tm("new-session", "-d", "-s", name, "-x", "126", "-y", "40", process.execPath, cli, "--offline", "--no-extensions", "--no-approve", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "-e", probe, "--session-dir", sessions, "--session", file, "--model", "probe/offline");
  try {
    await snapshot("start", held ? /Жду ответа .*ctx .*compact@/ : /На паузе .*ctx .*compact@/);
    await command("gs", held ? /Цель: Жду ответа/ : /Цель: На паузе/);
    await command("gw", /Подробности: GOAL.md/);
    send("/g");
    await snapshot("suggest", /gp .*Поставить активную цель/);
    send("Escape"); await wait(400); send("C-u"); await wait(400);
    if (!held) assert.equal(status(await command("gr", /Цель возобновлена/)), "active");
    assert.equal(status(await command("gp", /Цель поставлена на паузу/)), "paused");
    if (held) assert.equal(status(await command("gr", /ждёт обычного решения/)), "paused");
    await command("context", /context: .*compact@/);
    assert.equal(status(await command("reload", /Reloaded keybindings/)), "paused");
    const cleared = await command("gc", /Цель очищена/);
    assert.equal(cleared.filter(e => e.customType === "goal-compact-goal" && e.data?.kind === "clear").length, 1);
    send("/gs", "Enter");
    await snapshot("empty", /Цель: нет активной цели/);
    assert.doesNotMatch(readFileSync(join(dir, `${name}-empty.txt`), "utf8"), /(?:Жду ответа|На паузе|Работаю) .*ctx /);
    if (held) {
      await command("context twin on", /twin=on/);
      await command("compact", /Сжатие контекста · причина: вручную/);
      const result = await snapshot("done", /Запасная сводка: .*Суммаризатор · запросов: 0/);
      assert.equal(result.filter(e => e.type === "compaction").length, 1);
      const card = result.findLast(e => e.customType === "goal-compact-card")?.data;
      assert.equal(card?.kind, "standard");
      assert.ok(card && "fallbackReason" in card && card.fallbackReason === "not-started");
      assert.doesNotMatch(readFileSync(join(dir, "waiting-done.txt"), "utf8"), /Сжатие контекста · причина/);
    }
  } finally { tm("kill-session", "-t", name); }
}

await withProbe(script, async start => {
  const rows = await start("seed");
  // До запроса решения ставим цель на паузу, чтобы проверить обычное возобновление без удержания.
  const first = rows.slice(0, rows.findIndex(e => e.customType === "goal-compact-projection") + 1);
  const goal = first.find(e => e.customType === "goal-compact-goal")?.data?.goal;
  assert.ok(goal);
  goal.status = "paused";
  await check(first, false);
  goal.status = "active";
  await check(rows, true);
});
const requests = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).kind);
assert.ok(requests.length && requests.every(kind => kind === "summary"));
console.log("Б4: команды, нижняя строка, перезагрузка и карточка сжатия проверены");
