import { test } from "node:test";
import assert from "node:assert/strict";
import { fakePi, type FakePi } from "../../test/support/pi-fake.js";
import { asPi } from "../support/as-pi.js";
import { RECORD } from "../../src/records.js";


function append(h: FakePi, id: string, role = "assistant") {
	h.setBranch([...h.ctx.sessionManager.getBranch(), { type: "message", id, message: { role, content: [{ type: "text", text: "Действие " + id }] } }]);
}
async function turn(h: FakePi) {
	const result = await h.event("turn_end", { outcome: "completed", toolResults: [], message: { role: "assistant", stopReason: "toolUse" } });
	await h.flush();
	return result;
}
async function prepare(h: FakePi, kept: string, customInstructions?: string) {
	const result = await h.event("session_before_compact", {
		branchEntries: h.ctx.sessionManager.getBranch(), reason: "threshold", willRetry: false, customInstructions,
		signal: new AbortController().signal, preparation: { firstKeptEntryId: kept, tokensBefore: 256100,
			settings: { reserveTokens: 16000, keepRecentTokens: 20000 }, messagesToSummarize: [], turnPrefixMessages: [] },
	});
	assert.ok(result && typeof result === "object" && "compaction" in result && result.compaction, JSON.stringify({ result, notices: h.notices, last: h.entries.at(-1) }));
	return result.compaction;
}
async function fixture(pending = false, tokens = 238000, keepRecentTokens?: number, request = "addition") {
	const routes: string[] = [];
	const prompts: string[] = [];
	let signal: AbortSignal | undefined;
	let release!: () => void;
	const wait = new Promise<void>(resolve => { release = resolve; });
	const h = fakePi({ twin: true, contextTokens: tokens, ...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
		models: [{ provider: "openai", id: "next", name: "Next", api: "openai-responses", baseUrl: "http://127.0.0.1:1",
			input: ["text"], reasoning: false, contextWindow: 300000, maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		complete: async (_model, input, options) => {
			prompts.push(JSON.stringify(input));
			signal = (options as { signal?: AbortSignal }).signal;
			const operation = JSON.stringify(input).match(/(?:append|rewrite)_history/)?.[0];
			const isBrief = !!operation;
			routes.push(isBrief ? "memory" : "normal");
			if (isBrief && pending) await wait;
			return { role: "assistant", stopReason: isBrief ? "toolUse" : "stop",
				content: isBrief ? [{ type: "toolCall", id: "local", name: operation, arguments: { text: "Готовый префикс", refs: [1] } }]
					: [{ type: "text", text: "## Цель\nОбычная передача" }],
				usage: { input: 99, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 199, cost: { input: 0.02, cacheRead: 0, cacheWrite: 0, output: 0, total: 0.02 } } };
		} });
	append(h, "addition", "user");
	if (request !== "addition") h.setBranch([...h.ctx.sessionManager.getBranch(), { type: "message", id: "request",
		message: { role: "user", content: [{ type: "text", text: request }] } }]);
	const created = await h.runTool("create_goal", { objective: "Проверка передачи" });
	const goalId = (created.details.goal as { goalId: string }).goalId;
	for (let i = 0; i < 12; i++) append(h, "m" + i);
	await turn(h);
	return { h, routes, release, goalId, signal, prompts };
}

test("готовая история без стратегического режима покрывает начало, хвост оставляет Pi", async () => {
	const { h, routes } = await fixture();
	assert.deepEqual(routes, ["memory"]);
	append(h, "tail"); append(h, "last");
	const result = await prepare(h, "tail");
	assert.deepEqual(routes, ["memory"]);
	assert.match(JSON.stringify(result), /Готовый префикс/);
	assert.match(JSON.stringify(result), /Начать работу/);
	assert.match(JSON.stringify(result), /Действие addition/);
	assert.doesNotMatch(JSON.stringify(result), /Действие tail/);
	assert.equal((result as { firstKeptEntryId: string }).firstKeptEntryId, "tail");
});
test("между репликами владельца двойник учитывает работу за несколько ходов до хвоста", async () => {
	const { h, routes } = await fixture(false, 238000, 3);
	for (const id of ["one", "two", "three"]) {
		append(h, id);
		await turn(h);
	}
	await turn(h); // Та же граница не требует новой сводки.
	append(h, "tail");
	const transfer = await prepare(h, "tail");
	assert.deepEqual(routes, ["memory", "memory", "memory", "memory"]);
	assert.equal((transfer as { details: { observerThrough: string } }).details.observerThrough, "three");
	assert.equal((transfer as { firstKeptEntryId: string }).firstKeptEntryId, "tail");
});

test("короткие ходы объединяются, пока есть запас хвоста; ввод не ждёт накопления", async () => {
	const { h, routes } = await fixture(false, 238000, 24000);
	for (const id of ["one", "two"]) {
		append(h, id);
		await turn(h);
	}
	await h.command("twin status");
	assert.match(h.notices.at(-1)!.text, /память до m11: ~.*новых событий: 2.*запросов: 1.*0\.0200/);
	assert.deepEqual(routes, ["memory"]);
	h.setBranch([...h.ctx.sessionManager.getBranch(), { id: "three", type: "message",
		message: { role: "assistant", content: [{ type: "text", text: "x".repeat(72_000) }] } }]);
	await turn(h);
	assert.equal(routes.length, 2);
	append(h, "fix", "user");
	await h.command("twin status");
	assert.match(h.notices.at(-1)!.text, /контекст изменился/);
	await turn(h);
	assert.equal(routes.length, 3);
	append(h, "tail");
	assert.match(JSON.stringify(await prepare(h, "tail")), /Действие fix/);
});

test("сигнал расширения в хвосте не отзывает память, одинаковая реплика без доказательств отзывает", async () => {
	for (const source of ["extension", "interactive", "unknown"]) {
		const { h, routes } = await fixture();
		const text = "Subagent updates above.";
		h.setBranch([...h.ctx.sessionManager.getBranch(),
			{ id: "result", type: "custom_message", customType: "subagent-notify", display: false, content: "Отчёт собран" },
			{ id: "capture", parentId: "result", type: "custom", customType: "pi-recall.prompt-input.v1",
				data: { sessionId: h.ctx.sessionManager.getSessionId(), origin: "live", inputSource: source, text } },
			{ id: "ticket", parentId: "capture", type: "custom_message", customType: RECORD.ticket, display: false, content: "" },
			{ id: "wake", parentId: "ticket", type: "message", message: { role: "user", content: text } }]);
		await prepare(h, "result");
		assert.deepEqual(routes, source === "extension" ? ["memory"] : ["memory", "normal"]);
	}
});

test("уведомление и вложенное поручение не смешиваются с сигналом пробуждения", async () => {
	const { h, prompts } = await fixture();
	const pointer = "You have 1 orchestration message. Run `orca-ide orchestration check --terminal term_aa01`.";
	const text = "Subagent updates above.";
	h.setBranch([...h.ctx.sessionManager.getBranch(),
		{ id: "report", type: "custom_message", customType: "subagent-notify", display: false, content: "Отчёт собран" },
		{ id: "capture", parentId: "report", type: "custom", customType: "pi-recall.prompt-input.v1",
			data: { sessionId: h.ctx.sessionManager.getSessionId(), origin: "live", inputSource: "extension", text } },
		{ id: "wake", parentId: "capture", type: "message", message: { role: "user", content: text } },
		{ id: "pointer", type: "message", message: { role: "user", content: pointer } },
		{ id: "instruction", type: "message", message: { role: "user", content: pointer + " Сохрани результат." } }]);
	await turn(h);
	assert.match(prompts.at(-1)!, /Отчёт собран/);
	assert.doesNotMatch(prompts.at(-1)!, /Subagent updates/);
	append(h, "tail");
	const transfer = await prepare(h, "tail") as { summary: string };
	assert.doesNotMatch(transfer.summary, /Subagent updates/);
	assert.match(transfer.summary, /"pointer",.*"possible-notice".*orchestration/);
	assert.match(transfer.summary, /"instruction",.*"user".*Сохрани результат/);
});

test("ошибку двойника не повторяем на каждом следующем шаге исполнителя", async () => {
	let requests = 0;
	const h = fakePi({ twin: true, contextTokens: 238000, complete: async () => {
		requests++;
		return { role: "assistant", stopReason: "length", content: [] };
	} });
	await h.command("twin on");
	await turn(h);
	append(h, "one");
	await turn(h);
	assert.equal(requests, 1);
	append(h, "addition", "user");
	await turn(h);
	assert.equal(requests, 2);
});

test("неготовую историю не ждём и не заказываем повторно", async () => {
	const { h, routes, release } = await fixture(true);
	append(h, "tail");
	const transfer = prepare(h, "tail");
	await h.flush();
	const order = [...routes];
	release();
	const result = await transfer;
	assert.deepEqual(order, ["memory", "normal"]);
	assert.match(JSON.stringify(result), /Обычная передача/);
	assert.doesNotMatch(JSON.stringify(result), /Готовый префикс/);
	await h.flush();
	const records = h.entries.filter(e => e.type === RECORD.observer);
	assert.equal(records.length, 1);
	assert.doesNotMatch(JSON.stringify(records), /Готовый префикс/);
	assert.match(JSON.stringify(records), /"called":true/);
});
test("большое поручение, готовая память и действующий план переходят вместе", async () => {
	const request = "Проверь выгрузку. ".repeat(1600) + "Сверь последнюю строку.";
	const { h, routes, goalId } = await fixture(false, 238000, undefined, request);
	await h.runTool("update_goal_work", { goal_id: goalId, expected_revision: 0, state: {
		outcome: "Выгрузка.", doneWhen: "Нет расхождений.", summary: "Осталась сверка итога.", activeDecisionIds: [],
		items: [{ id: "total", title: "Сверить итог", status: "active", source: "user" }],
	} });
	append(h, "tail");
	const transfer = await prepare(h, "tail") as { summary: string; firstKeptEntryId: string };
	assert.deepEqual(routes, ["memory"]);
	assert.equal(transfer.firstKeptEntryId, "tail");
	assert.ok(transfer.summary.includes(request));
	assert.match(transfer.summary, /Готовый префикс/);
	assert.match(transfer.summary, /Осталась сверка итога/);
});

test("нет места для полного поручения — не передаём его обрывок", async () => {
	const { h, routes } = await fixture(false, 238000, undefined, "Ж".repeat(150000));
	append(h, "tail");
	const result = await prepare(h, "tail");
	assert.deepEqual(routes, ["memory", "normal"]);
	assert.match(JSON.stringify(result), /Обычная передача/);
});

test("учитываем весь оставленный ход, даже если он больше настроенного хвоста", async () => {
	const { h, routes } = await fixture();
	h.setBranch([...h.ctx.sessionManager.getBranch(), { type: "message", id: "tail",
		message: { role: "assistant", content: [{ type: "text", text: "x".repeat(960000) }] } }]);
	const result = await prepare(h, "tail");
	assert.deepEqual(routes, ["memory", "normal"]);
	assert.match(JSON.stringify(result), /Обычная передача/);
});

test("сверка перед завершением обновляет учёт, но не отменяет готовую память", async () => {
	const { h, routes } = await fixture();
	await assert.rejects(h.tool("update_goal").execute("check", { status: "complete", verification: "Всё сверено" },
		undefined, undefined, asPi(h.ctx)), /agreement_check/);
	append(h, "tail");
	const result = await prepare(h, "tail");
	assert.deepEqual(routes, ["memory"]);
	assert.match(JSON.stringify(result), /Готовый префикс/);
});

test("смена условий и возврат старого текста не маскируют правку между шагами", async () => {
	const { h, routes } = await fixture();
	const branch = h.ctx.sessionManager.getBranch();
	const set = branch.findLast(e => e.customType === RECORD.goal && (e.data as { kind?: string })?.kind === "set")!;
	const data = set.data as { goal: object };
	h.setBranch([...branch, { ...set, id: "edit", data: { ...data, goal: { ...data.goal, objective: "Другое поручение" } } },
		{ ...set, id: "restore" }]);
	append(h, "tail");
	const result = await prepare(h, "tail");
	assert.deepEqual(routes, ["memory", "normal"]);
	assert.match(JSON.stringify(result), /Обычная передача/);
});

test("актуальный план не требует пересказа истории при сжатии", async () => {
	const { h, routes, goalId, release } = await fixture(true);
	await h.runTool("update_goal_work", { goal_id: goalId, expected_revision: 0, state: {
		outcome: "Устойчивость после сбоя.", doneWhen: "Повтор не теряет записи.", summary: "Теперь проверяем переподключение.", activeDecisionIds: [],
		items: [{ id: "retry", title: "Сравнить число записей", status: "active", source: "user" }],
	} });
	release();
	await h.flush();
	append(h, "tail");
	const transfer = await prepare(h, "tail");
	assert.deepEqual(routes, ["memory"]);
	assert.match(JSON.stringify(transfer), /Готовый префикс/);
	assert.match(JSON.stringify(transfer), /Теперь проверяем переподключение/);
});
test("ревизия на входе не доказывает свежесть пересказа — передаём записанный план", async () => {
	const { h, goalId, routes } = await fixture();
	await h.runTool("update_goal_work", { goal_id: goalId, expected_revision: 0, state: {
		outcome: "Готовая выгрузка", doneWhen: "Проверен порядок", summary: "Файл уже выгружен.",
		activeDecisionIds: [], items: [{ id: "sort", title: "Сверить порядок строк", status: "active", source: "user" }],
	} });
	append(h, "fix", "user");
	await turn(h);
	append(h, "tail");
	const transfer = await prepare(h, "tail") as { summary: string };
	assert.deepEqual(routes, ["memory", "memory"]);
	assert.match(transfer.summary, /Файл уже выгружен/);
	assert.match(transfer.summary, /Сверить порядок строк/);
	assert.equal(transfer.summary.split("<untrusted_goal_work_snapshot>").length, 2);
});

test("напоминание об отчёте не создаёт дыру в истории, чужое сообщение не теряется", async () => {
	for (const own of [true, false]) {
		const { h, goalId, routes } = await fixture();
		h.setBranch([...h.ctx.sessionManager.getBranch(), { type: "custom_message", id: "notice",
			customType: own ? RECORD.progressDue : "external", content: "Сообщение", display: false,
			details: { kind: "progress_due", goalId, reason: "compaction" } }]);
		append(h, "tail");
		const result = await prepare(h, "tail");
		assert.deepEqual(routes, own ? ["memory"] : ["memory", "normal"]);
		assert.match(JSON.stringify(result), own ? /Готовый префикс/ : /Обычная передача/);
	}
});
for (const why of ["gap", "authority", "manual", "unknown", "short"]) {
	test("штатная передача, если готовая история неприменима: " + why, async () => {
		const { h, routes } = await fixture(false, why === "short" ? 8000 : 238000);
		if (why === "gap" || why === "authority") append(h, "new", why === "authority" ? "user" : "assistant");
		append(h, "tail");
		const result = await prepare(h, why === "unknown" ? "missing" : "tail", why === "manual" ? "Запомни контрольный результат" : undefined);
		assert.deepEqual(routes, why === "short" ? ["normal"] : ["memory", "normal"]);
		assert.match(JSON.stringify(result), /Обычная передача/);
	});
}

test("off отменяет незаконченный запрос и не подставляет его ответ после on", async () => {
	const { h, release, routes } = await fixture(true);
	await h.command("twin off");
	await h.command("twin on");
	release();
	await h.flush();
	append(h, "tail");
	assert.match(JSON.stringify(await prepare(h, "tail")), /Обычная передача/);
	assert.deepEqual(routes, ["memory", "normal"]);
	assert.equal(h.footers.filter(s => s.includes("готовлю сводку")).length, 1);
});

test("отключение окна отменяет подготовку, но не меняет выбор двойника", async () => {
	const { h, release, signal, routes } = await fixture(true);
	assert.equal(signal?.aborted, false);
	const before = h.footers.length;
	await h.command("off");
	assert.match(h.notices.at(-1)!.text, /приостановлен/);
	assert.equal(signal?.aborted, true);
	assert.ok(h.footers.slice(before).includes(""));
	release();
	await h.flush();
	const records = h.entries.filter(e => e.type === RECORD.observer);
	assert.equal(records.length, 1);
	assert.doesNotMatch(JSON.stringify(records), /Готовый префикс/);
	append(h, "new", "user");
	await turn(h);
	assert.deepEqual(routes, ["memory"]);
	await h.command("economy");
	await turn(h);
	assert.deepEqual(routes, ["memory", "memory"]);
});

test("при завершении цели не ждём ответ фоновой модели и убираем её статус", async () => {
	const { h, release, signal } = await fixture(true);
	assert.equal(signal?.aborted, false);
	await h.runTool("update_goal", { status: "complete", verification: "Сборка прошла" });
	await h.command("twin status");
	assert.match(h.notices.at(-1)!.text, /twin=off/);
	assert.equal(signal?.aborted, true);
	assert.doesNotMatch(h.notices.at(-1)!.text, /готовлю/);
	release();
	await h.flush();
	assert.doesNotMatch(JSON.stringify(h.entries.filter(e => e.type === RECORD.observer)), /Готовый префикс/);
});

for (const manual of [true, false]) {
	test("после закрытия цели обычная память начинается с итога, ручной режим " + (manual ? "сохранён" : "включён заново"), async () => {
		const { h, routes, prompts } = await fixture();
		append(h, "tail");
		const first = await prepare(h, "tail") as { summary: string; details: object };
		assert.match(first.summary, /Начать работу/);
		h.setBranch([...h.ctx.sessionManager.getBranch(), { ...first, type: "compaction", id: "cut" }]);
		if (manual) await h.command("twin on");
		await h.runTool("update_goal", { status: "complete", verification: "Сборка прошла" });
		await h.command("twin show");
		assert.match(h.notices.at(-1)!.text, /Начать работу/);
		if (!manual) await h.command("twin on");
		append(h, "result");
		append(h, "next", "user");
		await turn(h);
		assert.deepEqual(routes, ["memory", "memory"]);
		const prompt = prompts.at(-1)!;
		assert.doesNotMatch(prompt, /Начать работу|Действие addition|Готовый префикс|Действие tail/);
		assert.match(prompt, /Действие result.*Действие next/);
		append(h, "end");
		const next = await prepare(h, "end") as { summary: string };
		assert.match(next.summary, /Действие next/);
		assert.doesNotMatch(next.summary, /Начать работу|Действие addition/);
		assert.deepEqual(routes, ["memory", "memory"]);
	});
}

test("при смене модели готовый ответ другого маршрута неприменим", async () => {
	const { h, routes } = await fixture();
	h.ctx.model = { ...h.ctx.model, id: "next", maxTokens: 4096 };
	await h.event("model_select", {});
	append(h, "tail");
	assert.match(JSON.stringify(await prepare(h, "tail")), /Обычная передача/);
	assert.deepEqual(routes, ["memory", "normal"]);
});

test("без Goal ручной режим переносит точные реплики и выбор владельца без второго пересказа", async () => {
	const h = fakePi({ twin: true, contextTokens: 238000, complete: async () => ({
		role: "assistant", stopReason: "toolUse",
		content: [{ type: "toolCall", id: "local", name: "append_history", arguments: { text: "Разобран ввод", refs: [1] } }],
	}) });
	await turn(h);
	assert.equal(h.entries.filter(e => e.type === RECORD.observer).length, 0);
	await h.command("twin on");
	h.setBranch([...h.ctx.sessionManager.getBranch(),
		{ id: "ask", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "ask_user" }] } },
		{ id: "answer", type: "message", message: { role: "toolResult", toolCallId: "c", toolName: "ask_user", isError: false,
			content: [{ type: "text", text: "Ответ: три" }], details: { cancelled: false, mode: "single", response: { kind: "freeform", text: "три" } } } }]);
	await turn(h);
	append(h, "tail");
	const result = await prepare(h, "tail") as { summary: string; details: { observerGoalId?: string } };
	assert.match(result.summary, /Начать работу.*\n.*Ответ: три/);
	assert.equal(result.details.observerGoalId, "");
});

test("изменённое сообщение не отправляется фоновому исполнителю", async () => {
	let requests = 0;
	const h = fakePi({ twin: true, contextTokens: 238000, complete: async () => { requests++; throw Error("неожиданный вызов"); } });
	await h.command("twin on");
	h.setBranch([...h.ctx.sessionManager.getBranch(), { type: "context_edit", id: "x", targetId: "user-1", replacement: null }]);
	await turn(h);
	assert.equal(requests, 0);
});
