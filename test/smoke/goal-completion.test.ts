import assert from "node:assert/strict";
import test from "node:test";
import { withProbe } from "../support/offline-pi.js";

const agreement = { owner_wants: "Сдать отчёт.", done_when: "Отчёт открывается и сумма в нём совпадает с выгрузкой." };
const verification = "Отчёт открыт; сумма 124 совпала с выгрузкой. Необязательный экспорт PDF не проверялся.";

for (const fresh of [false, true]) {
  test(fresh ? "Pi закрывает цель вторым вызовом с обоснованием" : "Pi не закрывает цель пустым повтором", { timeout: 30_000 }, async () => {
    await withProbe({ calls: {
      1: ["create_goal", { objective: "Сдать отчёт", agreement, self_decided: [] }],
      2: ["update_goal", { status: "complete", ...(fresh ? {} : { verification }) }],
      3: ["update_goal", { status: "complete", ...(fresh ? { verification } : {}) }],
    }, heavySteps: [], lastStep: 4 }, async (start) => {
      const rows = await start(fresh ? "verified" : "empty-repeat");
      const results = rows.filter(row => row.message?.role === "toolResult" && row.message.toolName === "update_goal");
      assert.deepEqual(results.map(row => row.message?.isError), [true, !fresh]);
      assert.match(JSON.stringify(results[0]?.message?.content), /agreement_check/);
      assert.match(JSON.stringify(results[0]?.message?.content), /Отчёт открывается/);
      const returned = JSON.stringify(results[0]?.message?.content);
      assert.match(returned, /восстанови замысел и задуманный результат/);
      assert.match(returned, /сравни с первоисточником автоматически/);
      assert.match(returned, /Доделай недостающее; готовое не переделывай/);
      assert.doesNotMatch(returned, /передай verification/);
      const reports = rows.filter(row => row.customType === "goal-compact-projection" && row.data?.kind === "progress_reported");
      assert.equal(reports.length, fresh ? 1 : 0);
      assert.equal(rows.some(row => row.customType === "goal-compact-goal" && row.data?.goal?.status === "complete"), fresh);
    });
  });
}
