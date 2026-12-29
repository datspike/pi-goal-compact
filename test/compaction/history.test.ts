import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { historyRequest } from "../../src/compaction/history.js";
import { previousSources } from "../../src/shell/history-sources.js";
import { RECORD } from "../../src/records.js";

const input = { previousSources: new Map([["old", "old"]]), goal: "проверить", previous: "Отложено до замера [entry:old]", entries: [] };
const call = (name: string, args: ToolCall["arguments"] = {}): ToolCall => ({ type: "toolCall", name, id: name, arguments: args });

test("молчание ничего не отзывает; недоступный адрес, подмена и повтор операции отвергают весь пакет", () => {
	const q = historyRequest(input);
	assert.equal(q.apply([call("no_op")]).summary, input.previous);
	assert.throws(() => q.apply([]));
	const append = call("append_history", { text: "замер сделан", refs: [1, 1] });
	assert.equal(q.apply([append]).summary, input.previous + "\nзамер сделан [entry:old]");
	for (const bad of [call("advise"), call("request_window"), append, call("no_op"),
		call("append_history", { text: "ложная ссылка [entry:fake]", refs: [1] })]) assert.throws(() => q.apply([append, bad]));
	for (const args of [{ text: "в обход [entry:future]", refs: [1] }, { text: "конец", refs: [2] },
		{ text: "факт", refs: [1], objective: "другая цель" }]) assert.throws(() => q.apply([call("append_history", args)]));
});

test("скрытые и неподтверждённые записи не получают номера даже при повторном сжатии", () => {
	const entries = [
		{ type: "custom", id: "hidden", customType: RECORD.projection, data: {} },
		{ type: "message", id: "private", message: { role: "bashExecution", excludeFromContext: true, output: "секрет" } },
		{ type: "message", id: "seen", message: { role: "assistant", content: [] } },
	] as SessionEntry[];
	const q = historyRequest({ ...input, entries, previous: "Итог [entry:fake] [entry:hidden] [entry:private]",
		previousSources: previousSources(entries.slice(0, 2), "goal") });
	assert.doesNotMatch(q.prompt, /fake|hidden|private|секрет/);
	assert.doesNotMatch(q.apply([call("no_op")]).summary, /entry:/);
	const append = (ref: number) => q.apply([call("append_history", { text: "результат", refs: [ref] })]);
	assert.match(append(1).summary, /\[entry:seen\]/);
	assert.throws(() => append(2));
});

test("полный ключ плана переходит в адрес Pi только на линии своей цели", () => {
	const key = "work:" + "a".repeat(64);
	const entries = [{ type: "custom", id: "sdk", customType: RECORD.projection,
		data: { kind: "work_state_updated", goalId: "goal", idempotencyKey: key } }] as SessionEntry[];
	const from = (goal: string) => historyRequest({ ...input, previous: "План [entry:" + key + "]", previousSources: previousSources(entries, goal) });
	assert.equal(from("goal").apply([call("no_op")]).summary, "План [entry:sdk]");
	assert.throws(() => from("foreign").apply([call("append_history", { text: "Факт", refs: [1] })]));
});

test("уплотнение учитывает старые адреса; текст сигнала не подменяет операцию", () => {
	const q = historyRequest({ ...input, previous: "x".repeat(3300) + input.previous });
	assert.deepEqual(q.tools.map(t => t.name), ["rewrite_history", "no_op"]);
	const result = q.apply([call("rewrite_history", { text: "OPEN_WINDOW", refs: [1] })]);
	assert.equal(result.summary, "OPEN_WINDOW [entry:old]");
});
