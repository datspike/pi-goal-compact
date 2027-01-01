import { contentText, type Message } from "@earendil-works/pi-ai";
import { serializeConversation } from "@earendil-works/pi-coding-agent";
import { say } from "../language.js";

// Только полные числовые строки. Не достраиваем итоги, не объявляем прогон успешным
// и не подмешиваем произвольный текст из конца лога к инструкции сводки.
const NODE = /^(?:(?:#|ℹ) tests \d+\r?\n(?:(?:#|ℹ) suites \d+\r?\n)?)?(?:#|ℹ) pass \d+\r?\n(?:#|ℹ) fail \d+(?:\r?\n(?:#|ℹ) (?:cancelled|skipped|todo) \d+)*\r?$/gm;
const PYTEST_COUNT = String.raw`\d+ (?:(?:subtests )?(?:failed|passed|skipped)|warnings?|errors?|xfailed|xpassed|deselected)`;
// После минуты pytest дописывает к секундам длительность в формате timedelta.
const PYTEST = new RegExp(String.raw`^(?:=+ )?${PYTEST_COUNT}(?:, ${PYTEST_COUNT})* in \d+(?:\.\d+)?s(?: \((?:\d+ days?, )?\d+:\d\d:\d\d\))?(?: =+)?\r?$`, "gm");
const UNITTEST = /^Ran \d+ tests? in [\d.]+s\r?\n\r?\n(?:OK|FAILED)(?: \([a-zA-Z]+=\d+(?:, [a-zA-Z]+=\d+)*\))?\r?$/gm;

// За отчётом могут оставаться таймер раннера и код завершения bash.
// Если следом есть другой текст (например, отмена), не отделяем от него цифры.
const END = /^(?:(?:#|ℹ) duration_ms [\d.]+\s*)?(?:Command exited with code \d+)?$/;

/** Сохраняет окончание последнего отчёта, только если SDK сократил сам результат. */
function omittedFooter(message: Message, serialized: string): { head: string; tail: string } | undefined {
	if (message.role !== "toolResult" || (message.toolName !== "bash" && message.toolName !== "codemode")) return undefined;
	const omitted = serialized.match(/\n\n\[\.\.\. (\d+) more characters truncated\]$/);
	if (!omitted) return undefined;
	const text = contentText(message.content, "");
	if (serialized.endsWith(text)) return undefined;
	const end = text.slice(-320);
	const firstBreak = end.indexOf("\n");
	if (firstBreak < 0) return undefined;
	const lines = end.slice(firstBreak + 1);
	const footer = [NODE, PYTEST, UNITTEST].flatMap(pattern => [...lines.matchAll(pattern)])
		.sort((a, b) => b.index - a.index)[0];
	if (!footer) return undefined;
	const suffix = lines.slice(footer.index + footer[0].length);
	const missing = Number(omitted[1]);
	if (suffix.length >= missing || !END.test(suffix.trim())) return undefined;
	const gap = missing - suffix.length - footer[0].length;
	// Если срез внутри отчёта, весь остаток известен. Вместо метки усечения
	// возвращаем недостающие символы, не разрывая число и не повторяя строки.
	if (gap < 0) {
		const head = serialized.slice(0, omitted.index);
		if (!head.endsWith(text.slice(0, -missing))) return undefined;
		return { head, tail: text.slice(-missing) };
	}
	// codemode собирает разные команды. Достраиваем только оборванную границу:
	// в пропуске перед цифрами может оказаться заголовок уже другого результата.
	if (message.toolName === "codemode" && text.slice(-missing, -missing + gap).trim()) return undefined;
	const label = say("\n[Фрагмент конца того же вывода]\n", "\n[Excerpt from the end of the same output]\n");
	return { head: serialized, tail: label + lines.slice(footer.index).trimEnd() };
}

/** Приоритет у последних команд. Начало каждого результата по-прежнему формирует Pi. */
export function serializeWithTestOutput(messages: Message[]): string {
	let left = 2048;
	const parts = messages.map(message => serializeConversation([message]));
	for (let i = messages.length - 1; i >= 0 && left > 0; i--) {
		const extra = omittedFooter(messages[i]!, parts[i]!);
		if (!extra || extra.tail.length > left) continue;
		parts[i] = extra.head + extra.tail;
		left -= extra.tail.length;
	}
	return parts.filter(Boolean).join("\n\n");
}
