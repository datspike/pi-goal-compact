import { Check } from "typebox/value";
import { checkpointParamsSchema } from "../../src/compaction/checkpoint.js";
import { getContextArgumentCompletions } from "../../src/shell/compaction.js";
import { describe, expect, test } from "../support/expect.js";
import type { CustomEntry, EntryRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { asPi } from "../support/as-pi.js";
import { fakePi as buildFakePi, type FakePi, type FakeOptions } from "../support/pi-fake.js";

const fakePi = (options: FakeOptions = {}) => buildFakePi({ checkpointCompactContinue: true, ...options });

const modeOf = (data: unknown): unknown => typeof data === "object" && data !== null && "mode" in data ? data.mode : undefined;

const params = { mainObjective: "Продолжить цель", completedCheckpoint: "Завершён этап", continuationTarget: "Сделать следующий шаг" };

async function startManual(runtime: FakePi) {
  const result = await runtime.runTool("checkpoint_compact_continue", params);
  expect(result.details.result).toBe("scheduled");
  await runtime.settle();
  expect(runtime.compactOptions).toHaveLength(1);
  const options = runtime.compactOptions[0];
  if (!options?.onComplete || !options.onError) throw new Error("сжатие запущено без обратных вызовов");
  return { ...options, onComplete: options.onComplete, onError: options.onError };
}

/** Результат сжатия для `onComplete`: обвязка его не читает. */
const COMPACTED = { summary: "", firstKeptEntryId: "kept", tokensBefore: 100 };

/** Доводит контрольную точку до отправленного билета. */
async function completeManual(runtime: FakePi) {
  const callback = await startManual(runtime);
  await runtime.event("session_before_compact", { reason: "manual", willRetry: false, preparation: { tokensBefore: 100 } });
  await runtime.event("session_compact", { reason: "manual", willRetry: false, compactionEntry: { tokensBefore: 100 } });
  callback.onComplete(COMPACTED);
  await runtime.flush();
  return callback;
}

describe("контрольная точка с продолжением", () => {
  test("без контрольной точки ход не запускает сжатие и не пишет журнал", async () => {
    const runtime = fakePi();
    await runtime.event("turn_end", { message: { role: "assistant" }, toolResults: [] });
    await runtime.settle();
    expect(runtime.compactOptions).toHaveLength(0);
    expect(runtime.audits()).toHaveLength(0);
  });

  test("сжатие ждёт успокоения хода и несёт структурированную точку", async () => {
    const runtime = fakePi();
    await runtime.runTool("checkpoint_compact_continue", params);
    expect(runtime.compactOptions).toHaveLength(0);
    await runtime.settle(false);
    expect(runtime.compactOptions).toHaveLength(0);
    await runtime.settle(true);
    expect(runtime.compactOptions[0]?.customInstructions).toContain("Главная цель");
    expect(runtime.compactOptions[0]?.customInstructions).toContain("Следующий шаг");
  });

  test("продолжение уходит скрытым билетом только после onComplete, когда Pi отпустил блокировку", async () => {
    const runtime = fakePi();
    const callback = await startManual(runtime);
    await runtime.event("session_before_compact", { reason: "manual", willRetry: false, preparation: { tokensBefore: 100 } });
    await runtime.event("session_compact", { reason: "manual", willRetry: false, compactionEntry: { tokensBefore: 12_000 } });
    expect(runtime.sent).toHaveLength(0);
    expect(runtime.audits("manual-tool").filter((entry) => entry.phase === "success")).toHaveLength(1);
    callback.onComplete(COMPACTED);
    await runtime.flush();
    expect(runtime.sent).toHaveLength(1);
    const { message, options } = runtime.sent[0] ?? {};
    expect(message).toMatchObject({ customType: "goal-compact-ticket", display: false });
    expect(message?.content).toContain("Сделать следующий шаг");
    expect(options).toEqual({ triggerTurn: true });
    expect(runtime.audits("manual-tool").map((entry) => entry.phase)).toEqual(["pending", "running", "success", "continuation-claimed", "send-attempted"]);
    callback.onError(new Error("late"));
    expect(runtime.sent).toHaveLength(1);
  });

  test("английскую сводку пишет расширение, а точка и продолжение пишутся по-английски", async () => {
    const runtime = fakePi({ language: "en" });
    expect(await runtime.event("session_before_tree", { preparation: { userWantsSummary: false } })).toBeUndefined();
    expect(await runtime.event("before_provider_request", { payload: { model: "fixture" } })).toBeUndefined();
    const callback = await completeManual(runtime);
    expect(callback.customInstructions).toContain("## Main objective");
    expect(callback.customInstructions).not.toContain("## Главная цель");
    expect(runtime.sent[0]?.message.content).toContain("Continue the main objective");
    // Сводку на английском тоже пишет расширение (Т11.3): без модели в контексте сжатие явно отменяется, как и на русском.
    for (const reason of ["threshold", "overflow"]) {
      expect(await runtime.event("session_before_compact", { reason, willRetry: reason === "overflow", preparation: { tokensBefore: 100 } })).toEqual({ cancel: true });
    }
  });

  test("неудачное сжатие пишет ошибку и не продолжает", async () => {
    const runtime = fakePi();
    const callback = await startManual(runtime);
    await runtime.event("session_compact_failed", { reason: "manual", willRetry: false });
    callback.onError(new Error("failed"));
    await runtime.flush();
    expect(runtime.sent).toHaveLength(0);
    expect(runtime.audits("manual-tool").filter((entry) => entry.phase === "error")).toHaveLength(1);
  });

  test("неудачная русская сводка по порогу явно отменяет сжатие без скрытого повтора", async () => {
    const runtime = fakePi();
    expect(await runtime.event("session_before_compact", { reason: "threshold", willRetry: false, preparation: { tokensBefore: 256_000 } })).toEqual({ cancel: true });
    await runtime.event("session_compact_failed", { reason: "threshold", willRetry: false });
    expect(runtime.compactOptions).toHaveLength(0);
    expect(runtime.sent).toHaveLength(0);
    expect(runtime.audits("external-unattributed").filter((entry) => entry.reason === "threshold").map((entry) => entry.phase)).toEqual(["contained", "error"]);
  });

  test("сжатие Pi по порогу снимает только ждущую точку и не делает второго сжатия", async () => {
    const runtime = fakePi({ language: "en" });
    await runtime.runTool("checkpoint_compact_continue", params);
    await runtime.event("session_before_compact", { reason: "threshold", willRetry: false, preparation: { tokensBefore: 256_000 } });
    await runtime.event("session_compact", { reason: "threshold", willRetry: false, compactionEntry: { tokensBefore: 256_000 } });
    await runtime.settle();
    expect(runtime.compactOptions).toHaveLength(0);
    expect(runtime.sent).toHaveLength(0);
    expect(runtime.audits("manual-tool").filter((entry) => entry.phase === "cancel")).toHaveLength(1);
  });

  test("повторный вызов во время ожидания и вызов после уже сделанного сжатия отклоняются", async () => {
    const runtime = fakePi();
    await runtime.runTool("checkpoint_compact_continue", params);
    expect((await runtime.runTool("checkpoint_compact_continue", params)).details.result).toBe("in_progress");
    const compacted = fakePi({ branch: [{ id: "u", type: "message", message: { role: "user", content: "x" } }, { id: "c", type: "compaction", summary: "s" }] });
    expect((await compacted.runTool("checkpoint_compact_continue", params)).details.result).toBe("already_compacted");
  });

  test("ждущее в очереди Pi сообщение заменяет продолжение", async () => {
    const runtime = fakePi({ language: "en" });
    const callback = await startManual(runtime);
    runtime.setPending(true);
    callback.onComplete(COMPACTED);
    await runtime.flush();
    expect(runtime.sent).toHaveLength(0);
  });

  test("реплика владельца во время сжатия отменяет продолжение", async () => {
    const runtime = fakePi({ language: "en" });
    const callback = await startManual(runtime);
    await runtime.event("input", { text: "стоп", source: "interactive" });
    callback.onComplete(COMPACTED);
    await runtime.flush();
    expect(runtime.sent).toHaveLength(0);
  });

  test("служебный ввод расширений не считается репликой владельца", async () => {
    const runtime = fakePi({ language: "en" });
    const callback = await startManual(runtime);
    await runtime.event("input", { text: "служебное", source: "extension" });
    callback.onComplete(COMPACTED);
    await runtime.flush();
    expect(runtime.sent).toHaveLength(1);
  });
});

describe("билет продолжения на входе в прогон", () => {
  const arrive = (runtime: FakePi, message: unknown) => runtime.event("before_agent_start", { type: "before_agent_start", messageType: "custom", message, systemPrompt: "", systemPromptOptions: {} });

  // В Pi 1.5 отмена из before_agent_start не останавливает запрос к модели: у прогона ещё нет
  // сигнала отмены. Поэтому отказ исполняется при первой сборке окна того же прогона.
  test("свежий билет проходит, устаревший прерывается при сборке окна и гаснет в нём", async () => {
    const runtime = fakePi({ language: "en" });
    await completeManual(runtime);
    const ticket = runtime.sent[0]!.message;
    await arrive(runtime, ticket);
    await runtime.event("context", { messages: [] });
    expect(runtime.aborts).toBe(0);
    await arrive(runtime, ticket);
    expect(runtime.aborts).toBe(0);
    await runtime.event("context", { messages: [] });
    expect(runtime.aborts).toBe(1);
    await runtime.event("context", { messages: [] });
    expect(runtime.aborts).toBe(1);

    const second = fakePi({ language: "en" });
    await completeManual(second);
    const stale = second.sent[0]!.message;
    await second.event("input", { text: "новая реплика", source: "interactive" });
    await arrive(second, stale);
    const context = await second.event("context", { messages: [{ role: "custom", ...stale }] });
    expect(second.aborts).toBe(1);
    expect(context).toHaveProperty("messages");
    expect(JSON.stringify(context)).not.toContain("Continue the main objective");
  });

  test("свой отказ билету не снимает следующую контрольную точку", async () => {
    const runtime = fakePi({ language: "en" });
    await completeManual(runtime);
    const ticket = runtime.sent[0]!.message;
    await runtime.event("input", { text: "новая реплика", source: "interactive" });
    await arrive(runtime, ticket);
    await runtime.runTool("checkpoint_compact_continue", params);
    await runtime.settle(true, true);
    expect(runtime.compactOptions).toHaveLength(2);
  });

  test("билет другого процесса прерывается, чужие сообщения не трогаются", async () => {
    const runtime = fakePi({ language: "en" });
    await arrive(runtime, { customType: "goal-compact-ticket", content: "x", details: { id: "a", runtime: "other", epoch: 0, kind: "checkpoint" } });
    await runtime.event("context", { messages: [] });
    expect(runtime.aborts).toBe(1);
    await arrive(runtime, { customType: "other-extension", content: "x" });
    await runtime.event("context", { messages: [] });
    expect(runtime.aborts).toBe(1);
  });

  test("текст отклонённого билета прежнего процесса гаснет в окне, выполненный билет из истории остаётся", async () => {
    const runtime = fakePi({ language: "en" });
    const done = { customType: "goal-compact-ticket", content: "прежний шаг", details: { id: "old", runtime: "other", epoch: 0, kind: "checkpoint" } };
    const stale = { customType: "goal-compact-ticket", content: "устаревший шаг", details: { id: "new", runtime: "other", epoch: 3, kind: "goal" } };
    const broken = { customType: "goal-compact-ticket", content: "битый билет" };
    await arrive(runtime, stale);
    const context = await runtime.event("context", { messages: [{ role: "custom", ...done }, { role: "custom", ...broken }, { role: "custom", ...stale }] });
    expect(runtime.aborts).toBe(1);
    const text = JSON.stringify(context);
    expect(text).toContain("прежний шаг");
    expect(text).not.toContain("устаревший шаг");
    expect(text).not.toContain("битый билет");
  });
});

test("незавершённый служебный запрос прежнего append-сжатия убирается из окна и из входа сводки", async () => {
  const id = "11111111-2222-3333-4444-555555555555";
  const service = { role: "custom", customType: "context-compaction-native", content: `[context-compaction-native:${id}] Сожми историю` };
  const reply = { role: "assistant", content: [{ type: "text", text: "служебный ответ" }] };
  const owner = { role: "user", content: "реплика владельца" };
  const branch = [
    { id: "u1", type: "message", message: { role: "user", content: "Начать работу" } },
    { id: "a1", type: "custom", customType: "context-compaction-native", data: { id, phase: "queued" } },
  ];
  const runtime = fakePi({ language: "en", branch });
  const context = await runtime.event("context", { messages: [{ role: "user", content: "Начать работу" }, service, reply, owner] });
  const text = JSON.stringify(context);
  expect(text).not.toContain("Сожми историю");
  expect(text).not.toContain("служебный ответ");
  expect(text).toContain("реплика владельца");
  const preparation = { tokensBefore: 100, messagesToSummarize: [service, reply, owner], turnPrefixMessages: [] };
  await runtime.event("session_before_compact", { reason: "threshold", willRetry: false, preparation });
  expect(preparation.messagesToSummarize).toEqual([owner]);
  // Та же метка без записи об отправке — обычная реплика.
  const plain = fakePi({ language: "en" });
  const untouched = await plain.event("context", { messages: [service, reply] });
  expect(untouched === undefined || JSON.stringify(untouched).includes("Сожми историю")).toBe(true);
});

test("карточка сжатия пишется после session_compact и читается прежним видом", async () => {
  const runtime = fakePi({ language: "en" });
  await runtime.event("session_before_compact", { reason: "threshold", willRetry: false, preparation: { tokensBefore: 258_796 } });
  expect(runtime.entries.filter((entry) => entry.type === "goal-compact-card")).toHaveLength(0);
  await runtime.event("session_compact", { reason: "threshold", willRetry: false, compactionEntry: { tokensBefore: 258_796, summary: "x".repeat(400), usage: { input: 250_000, cacheRead: 0, cost: { total: 0.04 } } } });
  const cards = runtime.entries.filter((entry) => entry.type === "goal-compact-card");
  expect(cards).toHaveLength(1);
  expect(cards[0]!.data).toMatchObject({ version: 2, kind: "standard", trigger: "threshold", tokensBefore: 258_796, summaryTokens: 100 });
  expect(JSON.stringify(cards[0]!.data)).not.toContain("xxxx");
  const theme = { fg: (_c: string, text: string) => text };
  for (const type of ["goal-compact-card", "context-compaction-card"]) {
    const render = runtime.renderers.get(type);
    if (!render) throw new Error(`нет отрисовки ${type}`);
    expect(render(asPi<CustomEntry>({ data: cards[0]!.data }), asPi<EntryRenderOptions>({ expanded: false }), asPi<Theme>(theme))?.render(200)[0]).toContain("standard compact");
  }
});

describe("append на текущее окно", () => {
  test("по умолчанию выключен и виден в /context status", async () => {
    const runtime = fakePi({ language: "en" });
    expect(runtime.entries.some((entry) => entry.type === "goal-compact-append")).toBe(false);
    await runtime.command("status");
    expect(runtime.notices.at(-1)!.text).toContain("append=off");
    expect(runtime.entries.some((entry) => entry.type === "goal-compact-append")).toBe(false);
  });

  test("включение и выключение пишется в журнал окна и видно в статусе", async () => {
    const runtime = fakePi({ language: "en" });
    await runtime.command("append on");
    expect(runtime.entries.find((entry) => entry.type === "goal-compact-append")!.data).toEqual({ enabled: true });
    expect(runtime.notices.at(-2)!.text).toContain("append=on");
    await runtime.command("append off");
    expect(runtime.entries.filter((entry) => entry.type === "goal-compact-append").at(-1)!.data).toEqual({ enabled: false });
    expect(runtime.notices.at(-1)!.text).toContain("append=off");
  });

  test("новое окно начинает с выключенного append, а старое восстанавливает выбор", async () => {
    const runtime = fakePi({ language: "en", branch: [{ id: "a", type: "custom", customType: "goal-compact-append", data: { enabled: true } }] });
    await runtime.event("session_start", { reason: "startup" });
    await runtime.command("status");
    expect(runtime.notices.some((entry) => entry.text.includes("append=on"))).toBe(true);
    const fresh = fakePi({ language: "en" });
    await fresh.event("session_start", { reason: "startup" });
    await fresh.command("status");
    expect(fresh.notices.some((entry) => entry.text.includes("append=off"))).toBe(true);
  });

  const preparation = { tokensBefore: 258_796, messagesToSummarize: [{ role: "user", content: "Начать работу", timestamp: 1 }], turnPrefixMessages: [], isSplitTurn: false, settings: { reserveTokens: 16_384, keepRecentTokens: 100 } };

  test("рабочая строка говорит о сжатии, а отказ append виден в карточке и в метриках", async () => {
    const runtime = fakePi({ language: "en" });
    await runtime.command("append on");
    await runtime.event("session_before_compact", { reason: "threshold", willRetry: false, preparation, branchEntries: [] });
    expect(runtime.workingMessages.some((text) => text.includes("Compact: standard summary"))).toBe(true);
    expect(runtime.notices.some((entry) => entry.level === "warning" && entry.text.includes("append was not applied") && entry.text.includes("no-captured-request"))).toBe(true);
    await runtime.event("session_compact", { reason: "threshold", willRetry: false, compactionEntry: { tokensBefore: 258_796, summary: "x".repeat(400) } });
    const card = runtime.entries.find((entry) => entry.type === "goal-compact-card")!.data;
    expect(card).toMatchObject({ kind: "standard", fallbackReason: "no-captured-request", appendCacheStatus: "not-attempted" });
    const metrics = runtime.entries.find((entry) => entry.type === "goal-compact-compact-metrics")!.data;
    expect(metrics).toMatchObject({ kind: "standard", fallbackReason: "no-captured-request", outcome: "saved", tokensBefore: 258_796 });
  });

  test("без включённого append обычная сводка не называет причину отказа", async () => {
    const runtime = fakePi({ language: "en" });
    await runtime.event("session_before_compact", { reason: "threshold", willRetry: false, preparation, branchEntries: [] });
    await runtime.event("session_compact", { reason: "threshold", willRetry: false, compactionEntry: { tokensBefore: 258_796, summary: "x".repeat(400) } });
    const card = runtime.entries.find((entry) => entry.type === "goal-compact-card")!.data;
    expect(card).toMatchObject({ kind: "standard" });
    expect((card as { fallbackReason?: string }).fallbackReason).toBeUndefined();
    expect(runtime.entries.some((entry) => entry.type === "goal-compact-append-attempt")).toBe(false);
  });
});

describe("режимы окна", () => {
  test("economy, long-once, long-chat и off меняют только окно модели и сохраняют thinking", async () => {
    const runtime = fakePi({ thinkingLevel: "max", modelSwitchThinkingLevel: "low" });
    await runtime.command("long-once");
    expect(runtime.ctx.model.contextWindow).toBe(372_000);
    expect(runtime.thinkingLevel).toBe("max");
    await runtime.command("long-chat");
    expect(runtime.ctx.model.contextWindow).toBe(467_904);
    await runtime.command("off");
    expect(runtime.ctx.model.contextWindow).toBe(600_000);
    await runtime.command("economy");
    expect(runtime.ctx.model.contextWindow).toBe(272_000);
  });

  test("ценовой порог не увеличивает окно маршрута", async () => {
    const runtime = fakePi({ registryContextWindow: 272_000, registryTiers: [{ inputTokensAbove: 272_000 }] });
    await runtime.command("long-chat");
    expect(runtime.ctx.model.contextWindow).toBe(272_000);
    expect(runtime.notices.some((entry) => entry.text.includes("нет подтверждённого окна"))).toBe(true);
  });

  for (const [registryContextWindow, registryTiers] of [[500_000, [{ inputTokensAbove: 272_000 }]], [1_000_000, []]] as const) {
    test(`длинное окно не зависит от цены: ${registryContextWindow}`, async () => {
      const runtime = fakePi({ registryContextWindow, registryTiers: [...registryTiers] });
      runtime.ctx.model.maxTokens = registryContextWindow === 500_000 ? 16_384 : 384_000;
      await runtime.command("long-once");
      expect(runtime.ctx.model.contextWindow).toBe(372_000);
      await runtime.command("long-chat");
      expect(runtime.ctx.model.contextWindow).toBe(registryContextWindow === 500_000 ? 479_520 : 600_000);
    });
  }

  test("проверенный маршрут расширяет сводку даже в economy, но не соседний адрес", async () => {
    const route = { provider: "custom", model: "large", baseUrl: "http://127.0.0.1:1", contextWindow: 600_000, source: "probe" };
    for (const exact of [true, false]) {
      const runtime = fakePi({ modelProvider: route.provider, modelId: route.model, registryContextWindow: 272_000, registryTiers: [],
        compactCapabilities: [exact ? route : { ...route, baseUrl: "http://127.0.0.1:2" }] });
      await runtime.command("status");
      expect(runtime.ctx.model.contextWindow).toBe(272_000);
      expect(runtime.notices.at(-1)?.text).toContain(`окно сводки=${exact ? 600_000 : 272_000}`);
      await runtime.command("long-once");
      expect(runtime.ctx.model.contextWindow).toBe(exact ? 372_000 : 272_000);
    }
  });

  test("long-once возвращается к economy только после успешного сжатия", async () => {
    const runtime = fakePi();
    await runtime.command("long-once");
    await runtime.event("session_compact_failed", { reason: "threshold", willRetry: false });
    expect(runtime.ctx.model.contextWindow).toBe(372_000);
    await runtime.event("session_compact", { reason: "threshold", willRetry: false, compactionEntry: { tokensBefore: 356_000 } });
    expect(runtime.ctx.model.contextWindow).toBe(272_000);
    expect(runtime.entries.some((entry) => entry.type === "goal-compact-mode" && modeOf(entry.data) === "economy")).toBe(true);
  });

  test("long-chat у порога оставляет место для сводки и полного ответа модели", async () => {
    const runtime = fakePi({ registryContextWindow: 272_000, registryTiers: [], modelProvider: "custom", modelId: "large",
      compactCapabilities: [{ provider: "custom", model: "large", baseUrl: "http://127.0.0.1:1", contextWindow: 600_000, source: "probe" }] });
    await runtime.command("long-chat");
    const tokensBefore = runtime.ctx.model.contextWindow - 16_000;
    const preparation = { tokensBefore, firstKeptEntryId: "tail", messagesToSummarize: [
      { role: "user", content: "a".repeat(tokensBefore * 4), timestamp: 1 },
    ], turnPrefixMessages: [], isSplitTurn: false, settings: { reserveTokens: 16_384, keepRecentTokens: 24_000 } };
    const result = await runtime.event("session_before_compact", {
      reason: "threshold", willRetry: false, preparation, branchEntries: [], signal: new AbortController().signal,
    });
    expect(result).toHaveProperty("compaction");
    expect(tokensBefore).toBe(451_904);
    expect(runtime.notices.some((entry) => entry.text.includes("compact@451904"))).toBe(true);
  });

  test("long-chat переживает сжатие, а off отдаёт порог Pi", async () => {
    const runtime = fakePi();
    await runtime.command("long-chat");
    await runtime.event("session_compact", { reason: "overflow", willRetry: true, compactionEntry: { tokensBefore: 590_000 } });
    expect(runtime.ctx.model.contextWindow).toBe(467_904);
    await runtime.command("off");
    expect(runtime.compactOptions).toHaveLength(0);
  });

  test("отказ setModel возвращает economy и сообщает об ограничении", async () => {
    const runtime = fakePi({ setModelResult: false });
    await runtime.command("long-chat");
    expect(runtime.ctx.model.contextWindow).toBe(272_000);
    expect(runtime.notices.some((entry) => entry.level === "error")).toBe(true);
    expect(runtime.entries.some((entry) => entry.type === "goal-compact-mode" && modeOf(entry.data) === "economy")).toBe(true);
  });

  test("частичный сбой setModel возвращает прежнюю модель", async () => {
    const runtime = fakePi({ setModelResults: ["reject", true], emitModelSelect: true });
    await runtime.command("long-chat");
    expect(runtime.ctx.model.contextWindow).toBe(272_000);
    expect(runtime.setModelCalls.map((model) => model.contextWindow)).toEqual([467_904, 272_000]);
  });

  test("сбой перехода к economy сохраняет длинный режим", async () => {
    const runtime = fakePi({ setModelResults: [true, "reject", true], emitModelSelect: true });
    await runtime.command("long-chat");
    await runtime.command("economy");
    expect(runtime.ctx.model.contextWindow).toBe(467_904);
    expect(runtime.notices.some((entry) => entry.text.includes("сохранён прежний режим"))).toBe(true);
    expect(runtime.notices.some((entry) => entry.text.includes("context: long-chat") && entry.text.includes("467904"))).toBe(true);
  });

  test("повторный сбой economy честно показывает фактическое окно", async () => {
    const runtime = fakePi({ setModelResults: ["reject", false, "reject", true], emitModelSelect: true });
    await runtime.command("long-chat");
    await runtime.command("economy");
    expect(runtime.ctx.model.contextWindow).toBe(467_904);
    expect(runtime.notices.some((entry) => entry.text.includes("context: economy") && entry.text.includes("467904") && entry.text.includes("source=fallback"))).toBe(true);
  });

  test("потерянное окно режима возвращается перед запросом хода", async () => {
    const runtime = fakePi();
    // Хост мог пересобрать модель из реестра без model_select: окно снова полное.
    runtime.ctx.model = { ...runtime.ctx.model, contextWindow: 600_000 };
    await runtime.event("before_agent_start", { type: "before_agent_start", prompt: "x", systemPrompt: "" });
    expect(runtime.ctx.model.contextWindow).toBe(272_000);
    expect(runtime.setModelCalls.map((model) => model.contextWindow)).toEqual([272_000]);
  });

  test("повторный сбой окна перед ходом не повторяет то же сообщение", async () => {
    const runtime = fakePi({ setModelResult: false });
    const turn = () => runtime.event("before_agent_start", { type: "before_agent_start", prompt: "x", systemPrompt: "" });
    const errors = () => runtime.notices.filter((entry) => entry.level === "error" && entry.text.includes("Не удалось применить окно контекста"));
    runtime.ctx.model = { ...runtime.ctx.model, contextWindow: 600_000 };
    await turn();
    await turn();
    expect(errors()).toHaveLength(1);
    // Успешная проверка снимает запомненный сбой: следующий такой же сообщается снова.
    runtime.ctx.model = { ...runtime.ctx.model, contextWindow: 272_000 };
    await turn();
    runtime.ctx.model = { ...runtime.ctx.model, contextWindow: 600_000 };
    await turn();
    expect(errors()).toHaveLength(2);
    // Другой маршрут той же модели — тоже новый сбой.
    runtime.ctx.model = { ...runtime.ctx.model, baseUrl: "http://other" };
    await turn();
    expect(errors()).toHaveLength(3);
  });

  test("режим восстанавливается из журнала прежнего расширения, старый порог молча игнорируется (К7)", async () => {
    const branch = [
      { id: "m", type: "custom", customType: "context-compaction-mode", data: { mode: "long-chat" } },
      { id: "t", type: "custom", customType: "checkpoint-compact-session-threshold", data: { kind: "tokens", value: 1 } },
    ];
    const runtime = fakePi({ branch, sessionId: `legacy-${Date.now()}` });
    await runtime.event("session_start", { reason: "startup" });
    await runtime.event("session_start", { reason: "reload" });
    expect(runtime.ctx.model.contextWindow).toBe(467_904);
    expect(runtime.notices.filter((entry) => entry.text.includes("порог"))).toHaveLength(0);
  });
});

for (const change of ["none", "model", "route", "api", "fork", "switch", "tree", "pending"] as const) test(`продолжение перепроверяет контекст после восстановления окна: ${change}`, async () => {
  const runtime = fakePi({ language: "en", emitModelSelect: true });
  await runtime.command("long-once");
  const callback = await startManual(runtime);
  await runtime.event("session_before_compact", { reason: "manual", willRetry: false, preparation: { tokensBefore: 100 } });
  await runtime.event("session_compact", { reason: "manual", willRetry: false, compactionEntry: { tokensBefore: 12_000 } });
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let waits = 0;
  runtime.setModelBarrier(async () => { if (waits++ === 0) { entered(); await blocked; } });
  callback.onComplete(COMPACTED);
  await reached;
  if (change === "model") runtime.ctx.model = { ...runtime.ctx.model, id: "different-model" };
  if (change === "route") runtime.ctx.model = { ...runtime.ctx.model, baseUrl: "https://changed.invalid/v1" };
  if (change === "api") runtime.ctx.model = { ...runtime.ctx.model, api: "different-api" };
  if (["model", "route", "api"].includes(change)) await runtime.event("model_select", {});
  if (change === "fork") await runtime.event("session_before_fork", {});
  if (change === "switch") await runtime.event("session_before_switch", {});
  if (change === "tree") await runtime.event("session_before_tree", { preparation: { userWantsSummary: false } });
  if (change === "pending") runtime.setPending(true);
  release();
  await runtime.flush();
  expect(runtime.sent).toHaveLength(change === "none" ? 1 : 0);
  expect(runtime.audits().filter((entry) => entry.phase === "send-attempted")).toHaveLength(change === "none" ? 1 : 0);
});

test("схема точки принимает необязательные режимы и не принимает прежние имена аргументов (К7)", () => {
  for (const language of ["ru", "en"] as const) {
    const schema = checkpointParamsSchema(language);
    expect(Check(schema, params)).toBe(true);
    for (const continuationMode of ["explicit_prompt", "plan_phase", "resume_existing_plan", "goal_loop", "auto_context_pressure"]) {
      expect(Check(schema, { ...params, continuationMode })).toBe(true);
    }
    expect(Check(schema, { ...params, continuationMode: "unknown" })).toBe(false);
    expect(Check(schema, { mainObjective: "a", completedCheckpoint: "b", nextStep: "c" })).toBe(false);
  }
});

test("подсказки /context на обоих языках", () => {
  expect(getContextArgumentCompletions("lo")?.map((item) => item.value)).toEqual(["long-once", "long-chat"]);
  expect(getContextArgumentCompletions("off", "en")?.[0]?.description).toContain("Restore");
  expect(getContextArgumentCompletions("twin st", "ru")?.[0]?.description).toBe("Показать режим суммаризатора");
  expect(getContextArgumentCompletions("twin st", "en")?.[0]?.description).toBe("Show summarizer status");
  expect(getContextArgumentCompletions("xyz")).toBeNull();
});
