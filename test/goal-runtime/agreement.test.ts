import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { GoalWorkingState } from "../../src/goal/format.js";
import { assistantMessage, createRuntimeHarness, sessionCompactEvent, settleRun } from "../support/runtime-harness.js";

type Harness = ReturnType<typeof createRuntimeHarness>;

const AGREEMENT = { owner_wants: "Собрать отчёт о продажах за квартал.", done_when: "Отчёт открывается и сходится с выгрузкой." };

async function read(harness: Harness): Promise<GoalWorkingState> {
  return (await harness.runTool("get_goal", {}) as { details: GoalWorkingState }).details;
}

async function setup(selfDecided: unknown[] = [{ kind: "assumption", text: "Квартал — календарный." }]) {
  const harness = createRuntimeHarness();
  await harness.runTool("create_goal", { objective: "Отчёт о продажах", agreement: AGREEMENT, self_decided: selfDecided });
  return harness;
}

/** Реплика владельца: событие ввода и запись в ветке, на которую расширение ставит ссылку. */
async function ownerSays(harness: Harness, id: string, text: string): Promise<void> {
  await harness.emit("input", { type: "input", text, source: "interactive" });
  harness.entries.push({ type: "message", id, parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: text, timestamp: Date.now() } });
}

async function endRun(harness: Harness): Promise<void> {
  await harness.emit("agent_end", { type: "agent_end", messages: [] });
}

test("create_goal требует договорённость и список «Решаю сам», пустой список допустим", async () => {
  const harness = createRuntimeHarness();
  await assert.rejects(harness.runTool("create_goal", { objective: "Отчёт", agreement: undefined }), /требует agreement/);
  await assert.rejects(harness.runTool("create_goal", { objective: "Отчёт", agreement: AGREEMENT, self_decided: undefined }), /требует self_decided/);
  await assert.rejects(harness.runTool("create_goal", { objective: "Отчёт", agreement: { owner_wants: "я".repeat(1500), done_when: "г".repeat(501) }, self_decided: [] }), /2000 знаков/);
  await harness.runTool("create_goal", { objective: "Отчёт", agreement: AGREEMENT, self_decided: [] });
  const goal = (await read(harness)).goal!;
  assert.deepEqual(goal.agreement, { ownerWants: AGREEMENT.owner_wants, doneWhen: AGREEMENT.done_when, revision: 1 });
  assert.deepEqual(goal.selfDecided, []);
});

test("пункты «Решаю сам» сохраняют вид, начинаются неподтверждёнными и переживают перезагрузку", async () => {
  const harness = await setup([{ kind: "assumption", text: "Квартал — календарный." }, { kind: "deferred_by_owner", text: "Формат выгрузки решим позже." }]);
  await harness.reloadSession("reload");
  const items = (await read(harness)).goal!.selfDecided!;
  assert.deepEqual(items.map((item) => [item.kind, item.state]), [["assumption", "unconfirmed"], ["deferred_by_owner", "unconfirmed"]]);
  assert.equal((await read(harness)).goal!.agreement!.revision, 1);
});

test("правка цели принимается только после реплики владельца и несёт новую редакцию договорённости", async () => {
  const harness = await setup();
  const amendment = { amendment: "Добавить разбивку по регионам.", agreement: { ...AGREEMENT, owner_wants: "Собрать отчёт о продажах с разбивкой по регионам." } };
  await assert.rejects(harness.runTool("amend_goal", amendment, undefined, { ownerReply: false }), /настоящий ответ владельца/);
  await ownerSays(harness, "owner-1", "Добавь разбивку по регионам.");
  await assert.rejects(harness.runTool("amend_goal", { amendment: "Добавить разбивку по регионам.", agreement: undefined }, undefined, { ownerReply: false }), /передай agreement/);
  const applied = await harness.runTool("amend_goal", amendment, undefined, { ownerReply: false }) as { details: { amendment_id: string } };
  const goal = (await read(harness)).goal!;
  assert.equal(goal.agreement!.revision, 2);
  assert.match(goal.agreement!.ownerWants, /по регионам/);
  // Ссылку на реплику владельца ставит расширение, а не модель (Т7.1).
  assert.equal(goal.agreement!.ownerEntryId, "owner-1");
  // Одна реплика разрешает одну правку: следующая ждёт новую реплику.
  await assert.rejects(harness.runTool("amend_goal", { ...amendment, amendment: "Ещё и по менеджерам." }, undefined, { ownerReply: false }), /настоящий ответ владельца/);
  // Восстановление документа по amendment_id цель не меняет и реплики не требует.
  await harness.runTool("amend_goal", { amendment_id: applied.details.amendment_id }, undefined, { ownerReply: false });
});

/** Подставляет только ответ Recall, ввод и момент доставки задаёт сам сценарий. */
function connectCapri(h: Harness, ttl = 60_000): void {
  h.onBusEvent("pi-goal-compact:claim-reply", raw => {
    const claim = raw as { sessionId: string; accept(expiresAt: number): void };
    assert.equal(claim.sessionId, "session");
    claim.accept(Date.now() + ttl);
  });
}

async function deliver(h: Harness, text: string): Promise<void> {
  await h.emit("message_start", { type: "message_start", message: { role: "user", content: text, timestamp: Date.now() } });
}

const change = { amendment: "Добавить разбивку по регионам.", agreement: { ...AGREEMENT, owner_wants: "Собрать отчёт о продажах с разбивкой по регионам." } };
const noExtraReply = { ownerReply: false };
const fromCapri = { type: "input", text: "Добавь разбивку по регионам.", source: "extension" } as const;

for (const source of ["interactive", "rpc"] as const) {
  for (const streamingBehavior of ["steer", "followUp"] as const) {
    test(`шаблон и навык из ${source} действуют только после доставки ${streamingBehavior}`, async t => {
      const root = await mkdtemp(join(tmpdir(), "pi-queue-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const path = join(root, "group.md");
      await writeFile(path, "---\ndescription: Группы\n---\nРазбивка: $1 / $2");
      const sourceInfo = { path, source: "local", scope: "user", origin: "top-level" } as const;
      const h = createRuntimeHarness({ idle: false, commands: [
        { name: "group", source: "prompt", sourceInfo },
        { name: "skill:check", source: "skill", sourceInfo },
      ] });
      await h.runTool("create_goal", { objective: "Продажи", agreement: AGREEMENT, self_decided: [] });
      // Повтор текста уже применённой поправки идемпотентен и права на новую не расходует.
      let revision = 1;
      const amend = () => h.runTool("amend_goal", { ...change, amendment: `Добавь группу ${revision + 1}.` }, undefined, noExtraReply);
      const reject = () => assert.rejects(amend(), /настоящий ответ владельца/);
      const accept = async () => {
        await amend();
        assert.equal((await read(h)).goal?.agreement?.revision, ++revision);
      };
      for (const [text, expanded] of [
        ['/group "по районам" C', "Разбивка: по районам / C"],
        ["/skill:check проверь", `<skill name="check" location="${path}">\nПроверка\n</skill>\n\nпроверь`],
      ] as const) {
        const input = { type: "input", source, streamingBehavior, text } as const;
        await h.emit("input", input);
        await reject();
        await deliver(h, expanded + " другое");
        await reject();
        await h.emit("input", input);
        await deliver(h, expanded);
        await accept();
        await reject();
        h.setPendingMessages(true);
        await h.emit("input", input);
        await deliver(h, "Раньше в очереди");
        await reject();
        h.setPendingMessages(false);
        await deliver(h, expanded);
        await accept();
        await reject();
      }
    });
  }
}

test("отклонённый RPC без режима очереди не разрешает поправку и не занимает место в очереди", async () => {
  const h = await setup();
  h.setIdle(false);
  await h.emit("input", { ...fromCapri, source: "rpc", streamingBehavior: "followUp" });
  h.setPendingMessages(true);
  await h.emit("input", { type: "input", source: "rpc", text: "Не принято" });
  await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  h.setPendingMessages(false);
  await deliver(h, fromCapri.text);
  await h.runTool("amend_goal", change, undefined, noExtraReply);
});

test("доставка RPC с изображением сохраняет право на поправку", async () => {
  const h = await setup();
  const image = { type: "image", data: "AA==", mimeType: "image/png" } as const;
  await h.emit("input", { ...fromCapri, source: "rpc", images: [image] });
  await h.emit("message_start", { type: "message_start", message: { role: "user", timestamp: Date.now(),
    content: [{ type: "text", text: fromCapri.text }, image] } });
  await h.runTool("amend_goal", change, undefined, noExtraReply);
});

test("обычный RPC даёт право на поправку только после доставки", async () => {
  const h = await setup();
  await h.emit("input", { ...fromCapri, source: "rpc" });
  await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  await deliver(h, fromCapri.text);
  await h.runTool("amend_goal", change, undefined, noExtraReply);
});

test("письмо Pi не наследует неиспользованное решение; следующий ввод владельца работает", async () => {
  const h = await setup();
  await ownerSays(h, "owner", "Вопрос о состоянии отчёта");
  await deliver(h, "Вопрос о состоянии отчёта");
  const peer = { role: "custom", customType: "recall:peer", content: change.amendment, timestamp: Date.now() };
  await h.emit("message_start", { type: "message_start", message: peer });
  await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  await assert.rejects(h.runTool("create_goal", { objective: "Новая цель", replace_existing: true }, undefined, noExtraReply), /замены незавершённой/);
  await h.emit("input", { ...fromCapri, source: "interactive", streamingBehavior: "steer" });
  await deliver(h, fromCapri.text);
  await h.runTool("amend_goal", change, undefined, noExtraReply);
});

test("только фактическая доставка Капри даёт поправку, а не метка, копия или соседняя Pi", async () => {
  const h = await setup();
  const details = { id: "capri-send:test" };
  const message = { role: "custom", customType: "recall:capri", content: fromCapri.text, timestamp: Date.now(), details };
  h.onBusEvent("pi-goal-compact:claim-capri-message", raw => {
    const claim = raw as { details: unknown; accept(expiresAt: number): void };
    if (claim.details === details) claim.accept(Date.now() + 60_000);
  });
  for (const other of [{ ...message, details: { ...details } }, { ...message, customType: "recall:peer" }]) {
    await h.emit("message_start", { type: "message_start", message: other });
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  }
  await h.emit("message_start", { type: "message_start", message });
  await h.runTool("amend_goal", change, undefined, noExtraReply);
  await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
});

test("поручение Capri открывает одну поправку только после доставки, в том числе после продвижения ветки и сжатия", async () => {
  const h = await setup();
  connectCapri(h);
  h.entries.push({ type: "session_info", id: "next", parentId: h.entries.at(-1)!.id, timestamp: new Date().toISOString(), name: "Отчёт" });
  await h.emit("input", fromCapri);
  await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  await deliver(h, fromCapri.text);
  await h.emit("session_compact", sessionCompactEvent());
  await h.runTool("amend_goal", change, undefined, noExtraReply);
  const amended = await read(h);
  assert.equal(amended.goal!.agreement!.revision, 2);
  assert.match(amended.goal!.agreement!.ownerWants, /по регионам/);
  await assert.rejects(h.runTool("amend_goal", { ...change, amendment: "Вторая правка" }, undefined, noExtraReply), /настоящий ответ владельца/);
});

for (const variant of ["истечение", "другой текст", "перезагрузка", "смена ветки", "пауза", "другая реплика", "старый ответ", "очередь", "конец хода"] as const) {
  test(`поправка через пульт отклоняется: ${variant}`, async () => {
    const h = await setup();
    if (variant === "очередь") h.setPendingMessages(true);
    if (variant === "старый ответ") await ownerSays(h, "old", "Как дела?");
    else connectCapri(h, variant === "истечение" ? -1 : 60_000);
    await h.emit("input", fromCapri);
    await deliver(h, variant === "другой текст" ? "Нет" : fromCapri.text);
    if (variant === "перезагрузка") await h.reloadSession("reload");
    if (variant === "смена ветки") await h.emit("session_tree", { type: "session_tree" });
    if (variant === "пауза") await h.runCommand("pause");
    if (variant === "другая реплика") await deliver(h, fromCapri.text);
    if (variant === "конец хода") await endRun(h);
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
    assert.equal(h.snapshot().goal?.agreement?.revision, 1);
  });
}

for (const variant of ["ветка", "цель", "редакция"] as const) {
  test(`между отправкой и доставкой сменилась ${variant}: агент получает поручение в текущей работе`, async () => {
    const h = await setup();
    connectCapri(h);
    if (variant === "редакция") await h.runTool("amend_goal", { ...change, amendment: "Уточнить срок" });
    if (variant === "цель") await h.runTool("create_goal", { objective: "Новая цель", replace_existing: true, agreement: AGREEMENT, self_decided: [] });
    await h.emit("input", fromCapri);
    if (variant === "ветка") await h.emit("session_tree", { type: "session_tree" });
    await deliver(h, fromCapri.text);
    await h.runTool("amend_goal", change, undefined, noExtraReply);
    assert.equal(h.snapshot().goal?.agreement?.revision, variant === "редакция" ? 3 : 2);
  });
}

for (const streamingBehavior of ["steer", "followUp"] as const) {
  test(`последний ${streamingBehavior} владельца после неизвестного начала очереди`, async () => {
    const h = await setup();
    h.setPendingMessages(true);
    await h.emit("input", { ...fromCapri, source: "interactive", streamingBehavior });
    await h.emit("message_start", { type: "message_start", message: { role: "user", content: fromCapri.text, timestamp: 1 } });
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
    h.setPendingMessages(false);
    await deliver(h, fromCapri.text);
    await h.runTool("amend_goal", change, undefined, noExtraReply);
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  });

  test(`при неизвестном начале очереди не передаём право с ${streamingBehavior} на неразличимый дубль`, async () => {
    const h = await setup();
    h.setPendingMessages(true);
    await h.emit("input", { ...fromCapri, source: "interactive", streamingBehavior });
    await deliver(h, fromCapri.text);
    h.setPendingMessages(false);
    await deliver(h, fromCapri.text);
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  });

  test(`реплика ${streamingBehavior} во время создания цели не расходуется до доставки`, async () => {
    const h = createRuntimeHarness({ idle: false });
    const text = "Добавить разбивку по регионам.";
    await h.emit("input", { type: "input", source: "interactive", streamingBehavior, text });
    await h.runTool("create_goal", { objective: "Отчёт о продажах", agreement: AGREEMENT, self_decided: [] });
    await deliver(h, text);
    await h.runTool("amend_goal", change, undefined, noExtraReply);
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  });

  test(`предыдущий ход не использует ${streamingBehavior} до показа агенту`, async () => {
    const h = await setup();
    await h.emit("input", { type: "input", source: "rpc", streamingBehavior, text: "Уточнение" });
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
    await deliver(h, "Другой текст");
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  });

  test(`расширение не наследует одновременный ответ владельца: ${streamingBehavior}`, async () => {
    const h = await setup();
    await h.emit("input", { ...fromCapri, source: "interactive", streamingBehavior });
    h.setPendingMessages(true);
    await h.emit("input", { ...fromCapri, streamingBehavior });
    await deliver(h, fromCapri.text);
    await deliver(h, fromCapri.text);
    await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  });

  test(`одинаковый текст: обычный ${streamingBehavior} не забирает полномочия Capri`, async () => {
    const h = await setup();
    await h.emit("input", { ...fromCapri, streamingBehavior });
    h.setPendingMessages(true);
    connectCapri(h);
    await h.emit("input", { ...fromCapri, streamingBehavior: "steer" });
    for (const capri of [streamingBehavior === "followUp", streamingBehavior === "steer"]) {
      await deliver(h, fromCapri.text);
      const attempt = h.runTool("amend_goal", change, undefined, noExtraReply);
      if (capri) await attempt;
      else await assert.rejects(attempt, /настоящий ответ владельца/);
    }
    assert.equal(h.snapshot().goal?.agreement?.revision, 2);
  });
}

test("вторая команда в очереди Pi не затирает первую и не расходуется вместе с ней", async () => {
  const h = await setup();
  connectCapri(h);
  await h.emit("input", fromCapri);
  h.setPendingMessages(true);
  await h.emit("input", { ...fromCapri, text: "Теперь ещё по каналам" });
  await deliver(h, fromCapri.text);
  await h.runTool("amend_goal", change, undefined, noExtraReply);
  const second = { ...change, amendment: "Добавить каналы" };
  await assert.rejects(h.runTool("amend_goal", second, undefined, noExtraReply), /настоящий ответ владельца/);
  await deliver(h, "Теперь ещё по каналам");
  await h.runTool("amend_goal", second, undefined, noExtraReply);
  assert.equal(h.snapshot().goal?.agreement?.revision, 3);
});

test("явная команда Capri разрешает заменить цель, но не изменить следом новую", async () => {
  const h = await setup();
  connectCapri(h);
  const text = "Замени цель";
  await h.emit("input", { ...fromCapri, text });
  await deliver(h, text);
  await h.runTool("create_goal", { objective: "Новая цель", replace_existing: true, agreement: AGREEMENT, self_decided: [] }, undefined, noExtraReply);
  assert.equal(h.snapshot().goal?.objective, "Новая цель");
  await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
});

for (const behavior of ["steer", "followUp"] as const) {
  for (const trusted of [true, false]) {
    test(`запуск от Capri не теряется перед ${behavior}: второй ввод ${trusted ? "от Capri" : "без полномочий"}`, async () => {
      const h = await setup();
      const text = "Замени цель";
      let allowClaim = true;
      h.onBusEvent("pi-goal-compact:claim-reply", raw => {
        const claim = raw as { accept(expiresAt: number): void };
        if (allowClaim) claim.accept(Date.now() + 60_000);
      });
      await h.emit("input", { ...fromCapri, text: trusted ? "Часть 1/2" : text });
      allowClaim = trusted;
      // Стартовое сообщение ещё не показано. В очереди Pi сообщений пока нет.
      await h.emit("input", { ...fromCapri, text, streamingBehavior: behavior });
      h.setPendingMessages(true);
      await deliver(h, trusted ? "Часть 1/2" : text);
      h.setPendingMessages(false);
      await deliver(h, text);
      const replace = () => h.runTool("create_goal", { objective: "Новая цель", replace_existing: true }, undefined, noExtraReply);
      if (trusted) {
        await replace();
        assert.equal(h.snapshot().goal?.objective, "Новая цель");
      } else await assert.rejects(replace(), /замены незавершённой/);
    });
  }
}

test("обычный запуск с тем же текстом не получает право следующего steer от Capri", async () => {
  const h = await setup();
  await h.emit("input", fromCapri);
  connectCapri(h);
  await h.emit("input", { ...fromCapri, streamingBehavior: "steer" });
  h.setPendingMessages(true);
  await deliver(h, fromCapri.text);
  await assert.rejects(h.runTool("amend_goal", change, undefined, noExtraReply), /настоящий ответ владельца/);
  h.setPendingMessages(false);
  await deliver(h, fromCapri.text);
  await h.runTool("amend_goal", change, undefined, noExtraReply);
});

for (const duplicate of [true, false]) {
  test(`после ${duplicate ? "повтора" : "ошибки договора"} нельзя подставить другую поправку`, async () => {
    const h = await setup();
    if (duplicate) await h.runTool("amend_goal", change);
    connectCapri(h);
    await h.emit("input", fromCapri);
    await deliver(h, fromCapri.text);
    if (duplicate) await h.runTool("amend_goal", change, undefined, noExtraReply);
    else await assert.rejects(h.runTool("amend_goal", { ...change, agreement: { ...AGREEMENT, owner_wants: " ".repeat(2) } }, undefined, noExtraReply));
    await assert.rejects(h.runTool("amend_goal", { ...change, amendment: "Вторая правка" }, undefined, noExtraReply), /настоящий ответ владельца/);
    if (!duplicate) await h.runTool("amend_goal", change, undefined, noExtraReply);
    assert.equal(h.snapshot().goal?.agreement?.revision, 2);
  });
}

test("поручение на поправку не разрешает заменить цель на паузе", async () => {
  const h = await setup();
  await h.runCommand("pause");
  await h.emit("input", { type: "input", source: "extension", text: "Новая цель" });
  await assert.rejects(h.runTool("create_goal", { objective: "Новая цель", replace_existing: true }, undefined, { ownerReply: false }), /замены незавершённой/);
  assert.equal(h.snapshot().goal?.status, "paused");
  await ownerSays(h, "new", "Замени цель");
  await h.runTool("create_goal", { objective: "Новая цель", replace_existing: true }, undefined, { ownerReply: false });
  assert.equal(h.snapshot().goal?.objective, "Новая цель");
});

test("автоматический ввод не подтверждает решение", async () => {
  const h = await setup();
  await h.emit("input", { type: "input", source: "extension", text: "Подтверждаю" });
  await assert.rejects(h.runTool("record_goal_note", { kind: "decision", action: "update", note_id: h.snapshot().goal!.selfDecided![0]!.id, confirmation: "confirmed" }), /владелец/);
});

test("подтвердить или отклонить пункт можно только в ходе, начатом репликой владельца", async () => {
  const harness = await setup();
  const added = await harness.runTool("record_goal_note", { kind: "decision", title: "Источник данных", decision: "Беру выгрузку из CRM.", rationale: "Других источников в задаче нет.", self_decided: "proposal" }) as { details: { selfDecidedId: string } };
  const itemId = added.details.selfDecidedId;
  assert.match(itemId, /^S-/);
  assert.equal((await read(harness)).goal!.selfDecided!.length, 2);
  await assert.rejects(harness.runTool("record_goal_note", { kind: "decision", action: "update", note_id: itemId, confirmation: "confirmed" }), /только владелец/);
  await ownerSays(harness, "owner-crm", "CRM подходит.");
  await harness.runTool("record_goal_note", { kind: "decision", action: "update", note_id: itemId, confirmation: "confirmed" });
  const confirmed = (await read(harness)).goal!.selfDecided!.find((item) => item.id === itemId)!;
  assert.equal(confirmed.state, "confirmed");
  assert.equal(confirmed.ownerEntryId, "owner-crm");
  await endRun(harness);
  await assert.rejects(harness.runTool("record_goal_note", { kind: "decision", action: "update", note_id: itemId, confirmation: "rejected" }), /только владелец/);
});

test("ответ владельца на ask_user открывает ход для подтверждения пункта", async () => {
  const harness = await setup();
  const itemId = (await read(harness)).goal!.selfDecided![0]!.id;
  const call = { type: "toolCall" as const, id: "ask-1", name: "ask_user", arguments: {} };
  const answer = { role: "toolResult" as const, toolCallId: call.id, toolName: "ask_user", isError: false, timestamp: 1,
    content: [{ type: "text" as const, text: "User answered: финансовый квартал" }],
    details: { mode: "single", cancelled: false, response: { kind: "freeform", text: "Нет, финансовый квартал." } } };
  await harness.emit("agent_start", { type: "agent_start" });
  await harness.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
  harness.entries.push({ type: "message", id: "answer-1", parentId: null, timestamp: new Date().toISOString(), message: answer });
  await harness.emit("turn_end", { type: "turn_end", turnIndex: 0, message: { ...assistantMessage("toolUse", { input: 1, output: 1 }), content: [call] }, toolResults: [answer] });
  await harness.runTool("record_goal_note", { kind: "decision", action: "update", note_id: itemId, confirmation: "rejected" });
  const item = (await read(harness)).goal!.selfDecided![0]!;
  assert.deepEqual([item.state, item.ownerEntryId], ["rejected", "answer-1"]);
  await harness.runTool("amend_goal", { amendment: "Финансовый квартал.", agreement: AGREEMENT }, undefined, { ownerReply: false });
  assert.equal(harness.snapshot().goal!.agreement!.revision, 2);
});

const verifying = { action: "publish", status: "verifying", phase: "Сверяю отчёт", summary: "Отчёт собран и сверен с выгрузкой.", verification: "Итоги отчёта совпали с выгрузкой.", nextStep: "Закрыть цель." };
const complete = (harness: Harness) => harness.runTool("update_goal", { status: "complete" }, undefined, { agreementCheck: "raw" });

test("первая попытка закрытия возвращает договорённость, вторая при тех же данных закрывает цель", async () => {
  const harness = await setup();
  await harness.runTool("report_goal_progress", verifying);
  await assert.rejects(complete(harness), (error: unknown) => {
    const receipt = JSON.parse((error as Error).message) as { stage: string; applied: boolean; message: string };
    assert.equal(receipt.stage, "agreement_check");
    assert.equal(receipt.applied, false);
    assert.match(receipt.message, /Собрать отчёт о продажах за квартал/);
    assert.match(receipt.message, /Квартал — календарный/);
    assert.match(receipt.message, /Отчёт открывается и сходится с выгрузкой/);
    assert.match(receipt.message, /исходному поручению и поправкам владельца/);
    assert.match(receipt.message, /восстанови замысел и задуманный результат/);
    assert.match(receipt.message, /найди слова владельца в истории сессии .* или открой согласованный бриф/);
    assert.match(receipt.message, /Сверь с фактом каждое требование/);
    assert.match(receipt.message, /извлеки их из текста инструментом и сравни с первоисточником/);
    assert.match(receipt.message, /В пределах поручения безопасно проверь, сможет ли получатель/);
    assert.match(receipt.message, /Доделай недостающее; готовое не переделывай/);
    return true;
  });
  assert.equal((await read(harness)).goal!.status, "active");
  await assert.rejects(complete(harness), /передай verification/);
  const done = await harness.runTool("update_goal", { status: "complete", verification: verifying.verification }, undefined, { agreementCheck: "raw" }) as { content: Array<{ text: string }>; details: { unconfirmedSelfDecided?: unknown[] } };
  assert.equal((await read(harness)).goal!.status, "complete");
  // Владелец видит, что агент решил сам без его слова (Т6.4).
  assert.match(done.content[0]!.text, /Не подтверждено владельцем:\n1\. \[допущение\] Квартал — календарный\./);
  assert.equal(done.details.unconfirmedSelfDecided?.length, 1);
});

test("правка плана или нового пункта после первой попытки требует сверки заново", async () => {
  const harness = await setup();
  const goalId = (await read(harness)).goal!.goalId;
  await harness.runTool("report_goal_progress", verifying);
  await assert.rejects(complete(harness), /agreement_check/);
  await harness.runTool("record_goal_note", { kind: "decision", title: "Округление", decision: "Округляю суммы до рубля.", rationale: "Так в выгрузке.", self_decided: "assumption" });
  // Новый пункт делает прежнюю проверку устаревшей (П8): договорённость возвращается снова, а без новой проверки цель не закрывается.
  await assert.rejects(complete(harness), /agreement_check/);
  await assert.rejects(complete(harness), /передай verification/);
  await harness.runTool("report_goal_progress", { ...verifying, verification: "Округление сверено с выгрузкой." });
  const plan = { outcome: "Отчёт о продажах.", doneWhen: "Отчёт сходится.", summary: "Отчёт собран.", activeDecisionIds: [], items: [{ id: "report", title: "Собрать отчёт", status: "done", source: "user", result: "Отчёт сходится с исходными данными" }] };
  await harness.runTool("update_goal_work", { goal_id: goalId, expected_revision: 0, state: plan });
  await assert.rejects(complete(harness), /agreement_check/);
  await harness.runTool("update_goal", { status: "complete", verification: "План сверен, итоги совпали с выгрузкой." }, undefined, { agreementCheck: "raw" });
  assert.equal((await read(harness)).goal!.status, "complete");
});

test("длинный текст проверки не отклоняется: запись обрезает его сама", async () => {
  const harness = await setup();
  await assert.rejects(complete(harness), /agreement_check/);
  const before = harness.entries.length;
  await harness.runTool("update_goal", { status: "complete", verification: "Итоги совпали с выгрузкой. ".repeat(100) }, undefined, { agreementCheck: "raw" });
  const stored = harness.entries.slice(before).flatMap((entry) => entry.type === "custom" ? [entry.data as { kind?: string; report?: { verification: string } }] : [])
    .find((data) => data.kind === "progress_reported")?.report?.verification ?? "";
  assert.equal([...stored].length, 2000);
  assert.ok(stored.endsWith("…"));
  assert.equal((await read(harness)).goal!.status, "complete");
});

test("текст в первой попытке не записывается, пустой повтор не закрывает цель даже после переоткрытия", async () => {
  const harness = await setup();
  const before = harness.entries.length;
  await assert.rejects(harness.runTool("update_goal", { status: "complete", verification: verifying.verification }, undefined, { agreementCheck: "raw" }), /agreement_check/);
  await harness.reloadSession("reload");
  await assert.rejects(complete(harness), /передай verification/);
  await assert.rejects(harness.runTool("update_goal", { status: "complete", verification: "  " }, undefined, { agreementCheck: "raw" }), /передай verification/);
  assert.ok(!harness.entries.slice(before).some((entry) => entry.type === "custom" && (entry.data as { kind?: string }).kind === "progress_reported"));
  assert.equal((await read(harness)).goal!.status, "active");
});

test("первая попытка возвращает на сверку, вторая с доказательством закрывает", async () => {
  const harness = await setup();
  await harness.runTool("report_goal_progress", { ...verifying, status: "working", verification: undefined, summary: "Отчёт собирается.", changed: "Собраны продажи за квартал." });
  await assert.rejects(complete(harness), /Если проверка не пройдена, продолжай работу/);
  assert.equal((await read(harness)).goal!.status, "active");
  await harness.runTool("update_goal", { status: "complete", verification: "Итоги отчёта совпали с выгрузкой." }, undefined, { agreementCheck: "raw" });
  assert.equal((await read(harness)).goal!.status, "complete");
});

test("с выключенной сверкой закрытие идёт с первой попытки, как в прежней сборке", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "goal-agreement-features-"));
  try {
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(join(cwd, ".pi", "goal-reports.json"), JSON.stringify({ features: { completionReturn: false } }));
    const harness = createRuntimeHarness({ cwd });
    await harness.emit("session_start", { type: "session_start", reason: "startup" });
    await harness.runTool("create_goal", { objective: "Отчёт о продажах", agreement: AGREEMENT, self_decided: [] });
    await harness.runTool("report_goal_progress", verifying);
    await complete(harness);
    assert.equal((await read(harness)).goal!.status, "complete");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("собранное расширение ставит договорённость за сводкой сжатия в каждом запросе", async () => {
  const harness = await setup();
  const summary = { role: "compactionSummary", summary: "## Цель\nПересказ.\n\n## Прогресс\n- шаг", tokensBefore: 10, timestamp: 1 };
  const results = await harness.emit("context", { type: "context", messages: [summary, { role: "user", content: "дальше", timestamp: 2 }] }) as Array<{ messages?: Array<{ role: string; customType?: string; content?: unknown; summary?: string }> } | undefined>;
  const messages = results.find((result) => result?.messages?.some((message) => message.customType === "goal-compact-agreement"))?.messages;
  assert.ok(messages, "договорённость должна попасть в окно");
  assert.equal(messages[0]!.summary, "## Прогресс\n- шаг");
  assert.equal(messages[1]!.customType, "goal-compact-agreement");
  assert.match(String(messages[1]!.content), /Собрать отчёт о продажах за квартал/);
});

async function continuationAfterPlan(harness: Harness): Promise<string> {
  const goalId = (await read(harness)).goal!.goalId;
  const plan = { outcome: "Пересказ результата в плане.", doneWhen: "Пересказ критерия в плане.", summary: "Отчёт собирается.", activeDecisionIds: [], items: [{ id: "report", title: "Собрать отчёт", status: "active", source: "user" }] };
  await harness.runTool("update_goal_work", { goal_id: goalId, expected_revision: 0, state: plan });
  await harness.runTool("report_goal_progress", { action: "publish", status: "working", phase: "Собираю отчёт", summary: "Начал сборку отчёта.", changed: "Подключена выгрузка.", nextStep: "Свести итоги." });
  await harness.emit("agent_start", { type: "agent_start" });
  await harness.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 });
  await harness.emit("turn_end", { type: "turn_end", turnIndex: 0, message: assistantMessage("stop", { input: 10, output: 2 }), toolResults: [] });
  const settled = await settleRun(harness);
  assert.equal(settled.continued, true);
  return String(settled.entries[0]?.content ?? "");
}

test("продолжение несёт шаг и план, но не пересказывает результат и критерий из договорённости", async () => {
  const text = await continuationAfterPlan(await setup());
  assert.match(text, /Собрать отчёт/);
  assert.doesNotMatch(text, /Пересказ результата в плане|Пересказ критерия в плане/);
  const cwd = await mkdtemp(join(tmpdir(), "goal-agreement-features-"));
  try {
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(join(cwd, ".pi", "goal-reports.json"), JSON.stringify({ features: { singleFactOwner: false } }));
    const legacy = createRuntimeHarness({ cwd });
    await legacy.emit("session_start", { type: "session_start", reason: "startup" });
    await legacy.runTool("create_goal", { objective: "Отчёт о продажах", agreement: AGREEMENT, self_decided: [] });
    assert.match(await continuationAfterPlan(legacy), /Пересказ критерия в плане/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("описание create_goal просит задать вопросы до цели, выключатель возвращает прежнее", async () => {
  const description = (harness: Harness) => String(harness.getToolMetadata("create_goal")?.description ?? "");
  const harness = createRuntimeHarness();
  await harness.emit("session_start", { type: "session_start", reason: "startup" });
  assert.match(description(harness), /спроси владельца одним пакетом ask_user[\s\S]*запиши свои допущения в self_decided/);
  const cwd = await mkdtemp(join(tmpdir(), "goal-agreement-features-"));
  try {
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(join(cwd, ".pi", "goal-reports.json"), JSON.stringify({ features: { askBeforeGoal: false } }));
    const quiet = createRuntimeHarness({ cwd });
    await quiet.emit("session_start", { type: "session_start", reason: "startup" });
    assert.doesNotMatch(description(quiet), /пакетом ask_user/);
    assert.match(description(quiet), /Создаёт долгую цель только после явной просьбы/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("GOAL.md показывает договорённость и состояние пунктов «Решаю сам» после подтверждения владельцем", async () => {
  const harness = await setup();
  const state = await read(harness);
  const path = fileURLToPath(state.artifactRefs.find((ref) => ref.artifact === "GOAL")!.path);
  const before = await readFile(path, "utf8");
  assert.match(before, /## Договорённость \(редакция 1\)[\s\S]*Собрать отчёт о продажах за квартал\.[\s\S]*\[допущение\] Квартал — календарный\.[\s\S]*Отчёт открывается и сходится с выгрузкой\./);
  const itemId = state.goal!.selfDecided![0]!.id;
  await ownerSays(harness, "owner-quarter", "Да, календарный.");
  await harness.runTool("record_goal_note", { kind: "decision", action: "update", note_id: itemId, confirmation: "confirmed" });
  await harness.waitForGoalProjection();
  assert.match(await readFile(path, "utf8"), /\[допущение — подтверждено владельцем\] Квартал — календарный\./);
});

test("каждая новая редакция договорённости один раз появляется в ленте, /gw показывает договорённость", async () => {
  const harness = await setup();
  const agreementEntries = () => harness.entries.filter((entry) => entry.type === "custom" && entry.customType === "goal-compact-observability"
    && String((entry.data as { key?: unknown }).key).startsWith("agreement")).map((entry) => (entry.type === "custom" ? entry.data as { lines: string[] } : { lines: [] }).lines.join("\n"));
  assert.equal(agreementEntries().length, 1);
  assert.match(agreementEntries()[0]!, /редакция 1[\s\S]*Собрать отчёт о продажах за квартал\.[\s\S]*1\. \[допущение\] Квартал — календарный\./);
  await ownerSays(harness, "owner-region", "Добавь разбивку по регионам.");
  await harness.runTool("amend_goal", { amendment: "Разбить отчёт по регионам.", agreement: { owner_wants: "Отчёт о продажах по регионам.", done_when: "Отчёт сходится по каждому региону." } }, undefined, { ownerReply: false });
  assert.equal(agreementEntries().length, 2);
  assert.match(agreementEntries()[1]!, /редакция 2[\s\S]*по регионам/);
  await harness.runSlashCommand("gw");
  const overview = harness.entries.filter((entry) => entry.type === "custom" && entry.customType === "goal-compact-observability").at(-1);
  const lines = (overview?.type === "custom" ? overview.data as { lines: string[] } : { lines: [] }).lines.join("\n");
  assert.match(lines, /Договорённость \(ред\. 2\): Отчёт о продажах по регионам\.\nГотово, когда: Отчёт сходится по каждому региону\.\nРешаю сам, не подтверждено:\n  1\. Квартал — календарный\./);
});

test("после смены пунктов «Решаю сам» прежний отчёт verifying не закрывает цель", async () => {
  const harness = await setup();
  const verifying = { action: "publish", status: "verifying", phase: "Проверяю отчёт", summary: "Отчёт собран и сверен.", verification: "Сверено с выгрузкой.", nextStep: "Закрыть цель." };
  await harness.runTool("report_goal_progress", verifying);
  const itemId = (await read(harness)).goal!.selfDecided![0]!.id;
  await ownerSays(harness, "owner-no", "Нет, квартал финансовый.");
  await harness.runTool("record_goal_note", { kind: "decision", action: "update", note_id: itemId, confirmation: "rejected" });
  await assert.rejects(harness.runTool("update_goal", { status: "complete", verification: undefined }), /передай verification/);
  assert.equal((await read(harness)).goal!.status, "active");
  await harness.runTool("report_goal_progress", { ...verifying, summary: "Отчёт пересобран по финансовому кварталу." });
  await harness.runTool("update_goal", { status: "complete" });
  assert.equal((await read(harness)).goal!.status, "complete");
});
