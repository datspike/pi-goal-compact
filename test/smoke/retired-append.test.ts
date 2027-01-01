import assert from "node:assert/strict";
import test from "node:test";
import { AGREEMENT, withProbe, type ProbeScript } from "../support/offline-pi.js";

const script: ProbeScript = {
  calls: {
    1: ["create_goal", { objective: "Проверить продолжение после открытия старой сессии.", agreement: AGREEMENT, self_decided: [] }],
    3: ["report_goal_progress", { action: "publish", status: "working", phase: "Работа", summary: "Факт сохранён.", changed: "Сохранён факт.", nextStep: "Продолжить." }],
    5: ["report_goal_progress", { action: "publish", status: "verifying", phase: "Проверка", summary: "Итог проверен.", verification: "Переход сжатия проверен.", nextStep: "Закрыть цель." }],
    6: ["update_goal", { status: "complete" }],
    7: ["update_goal", { status: "complete", verification: "Сводка сохранена и продолжение завершилось." }],
  },
  heavySteps: [4], lastStep: 8,
};

test("настоящий Pi открывает старую сессию с включённым append, но сжимает её обычной сводкой", { timeout: 60000 }, async () => {
  await withProbe(script, async (start, requests) => {
    const fresh = await start("seed");
    const user = fresh.find(row => row.message?.role === "user");
    assert.ok(user && "id" in user);
    const oldSwitch = { type: "custom", id: "old-mode", parentId: user.id, timestamp: new Date().toISOString(),
      customType: "goal-compact-append", data: { enabled: true } };
    const oldCard = { type: "custom", id: "old-card", parentId: oldSwitch.id, timestamp: oldSwitch.timestamp,
      customType: "goal-compact-card", data: { version: 2, kind: "append", tokensBefore: 256_500, summaryTokens: 400 } };
    const seed = [fresh[0], { ...user, parentId: null }, oldSwitch, oldCard].map(row => JSON.stringify(row)).join("\n") + "\n";
    const rows = await start("restored", { seed, prompt: "Продолжить восстановленную историю.", command: "/context append on" });
    assert.deepEqual(rows.filter(row => row.customType === oldSwitch.customType), [oldSwitch]);
    assert.ok(!rows.some(row => row.customType === "goal-compact-append-attempt"));
    assert.equal(rows.filter(row => row.type === "compaction").length, 1);
    const cards = rows.filter(row => row.customType === "goal-compact-card");
    assert.deepEqual(cards[0], oldCard);
    assert.deepEqual(cards.map(row => row.data?.kind), ["append", "standard"]);
    assert.deepEqual(rows.filter(row => row.customType === "goal-compact-compact-metrics").map(row => row.data?.kind), ["standard"]);
    assert.ok(rows.some(row => row.customType === "goal-compact-goal" && row.data?.goal?.status === "complete"));
    const log = requests("restored");
    assert.ok(log.some(row => row.kind === "summary"));
    assert.ok(log.some(row => row.kind === "turn" && row.step === 5 && row.window.includes("Продолжить проверку.")));
  });
});
