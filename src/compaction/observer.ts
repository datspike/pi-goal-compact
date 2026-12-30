import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { say } from "../language.js";
import { isHumanUserMessage } from "./checkpoint.js";
import { withoutFileTracking } from "./file-hints.js";


function excerpt(value: string, limit: number): string {
	if (value.length <= limit) return value;
	const side = Math.floor(limit / 2);
	return value.slice(0, side) + say(" …[фрагмент пропущен]… ", " …[excerpt omitted]… ") + value.slice(value.length - side);
}

// Наблюдателю нужны свидетельства и их адреса, не мысли модели и не двоичные вложения.
function contents(value: unknown, limit: number): string {
	if (typeof value === "string") return excerpt(value, limit);
	if (!Array.isArray(value)) return "";
	return excerpt(value.map(part => {
		if (part.type === "text") return part.text;
		if (part.type === "toolCall") return part.name + " " + excerpt(JSON.stringify(part.arguments ?? {}), 680);
		return part.type === "image" ? "[image]" : "";
	}).filter(Boolean).join("\n"), limit);
}

/** Отчёт содержит результат работы, даже если его не показывают в ленте. */
export function isChildReport(entry: SessionEntry): boolean {
	return entry.type === "custom_message" && (entry.customType === "subagent-notify" || entry.customType === "subagent-incremental-child-notify");
}

/** Уведомление терминала может прийти как ручной ввод. Помечаем сомнение, не теряя ни текста, ни отзыва. */
export function inputLabel(text: string): string {
	return /^You have [1-9]\d* orchestration messages?\. Run `orca(?:-ide|-dev)? orchestration check --terminal term_[\da-f-]+`\.$/i.test(text)
		? "possible-notice" : "user";
}

/** Адрес можно присвоить только записи, текст которой доступен наблюдателю. */
export function observerSource(entry: SessionEntry, entries: SessionEntry[]): boolean {
	if (entry.type === "branch_summary") return true;
	if (entry.type === "custom_message") return entry.display || isChildReport(entry);
	if (entry.type !== "message") return false;
	const m = entry.message;
	return m.role === "assistant" || m.role === "toolResult" ||
		(m.role === "user" && isHumanUserMessage(entry, entries)) ||
		(m.role === "bashExecution" && !m.excludeFromContext);
}

/** Проекция только новой части ветки. У каждого наблюдения остаётся адрес исходной записи. */
export function observerEvents(entries: SessionEntry[], address: (id: string) => string = id => id): string {
	// У всех сводок /tree вместе объём десяти ответов исполнителя. Иначе после
	// нескольких переходов старые ветки могут занять всё окно отдельной модели.
	const branches = entries.filter(entry => entry.type === "branch_summary").length;
	const branchLimit = 24_000 / Math.max(1, branches);
	return entries.filter(entry => observerSource(entry, entries)).map(entry => {
		const id = address(entry.id);
		if (entry.type === "branch_summary") return [id, "branch", excerpt(withoutFileTracking(entry.summary, [entry.details]), branchLimit)];
		if (entry.type === "custom_message") return [id, "notice", contents(entry.content, 1500)];
		if (entry.type !== "message") return;
		const m = entry.message;
		if (m.role === "user") {
			const text = contents(m.content, Infinity);
			return [id, inputLabel(text), text];
		}
		if (m.role === "assistant") return [id, m.role, contents(m.content, 2400)];
		if (m.role === "toolResult") return [id, m.toolName, m.isError ? "error" : "result",
			contents(m.content, m.toolName === "ask_user" ? Infinity : m.isError ? 1600 : 850)];
		if (m.role === "bashExecution") return [id, "bash", m.exitCode, excerpt(m.output, 850)];
		return;
	}).filter(Boolean).map(row => JSON.stringify(row)).join("\n");
}
