import assert from "node:assert/strict";
import test from "node:test";
import { serializeConversation } from "@earendil-works/pi-coding-agent";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { serializeWithTestOutput } from "../../src/compaction/test-output.js";
import { inLanguage } from "../../src/language.js";

const log = (text: string, toolName = "bash"): ToolResultMessage => ({
	role: "toolResult", toolCallId: "test", toolName, content: [{ type: "text", text }], isError: false, timestamp: 1,
});
const prefix = "Первая ошибка\n" + ".".repeat(2600) + "\n";
const tap = "# tests 11\n# suites 0\n# pass 9\n# fail 1\n# cancelled 0\n# skipped 1\n# todo 0";

for (const footer of [tap, "=== 2 failed, 41 passed in 1.01s ===", "Ran 13 tests in 0.123s\r\n\r\nFAILED (failures=1, errors=1)", "ℹ pass 20\nℹ fail 0"]) {
	test("сжатие не вытесняет первую ошибку концом отчёта: " + footer.split("\n")[0], () => {
		const messages = [log(prefix + footer + "\n")];
		const native = serializeConversation(messages);
		assert.ok(!native.includes(footer));
		const result = serializeWithTestOutput(messages);
		assert.ok(result.startsWith(native));
		assert.ok(result.endsWith(footer));
		assert.equal(serializeConversation(messages), native);
	});
}

test("pytest: категория не зависит от её места в строке итогов", () => {
	for (const result of ["1 xfailed", "1 xpassed", "1 deselected", "3 deselected, 1 xfailed", "1 warning, 2 errors", "1 passed, 2 subtests failed"]) {
		const footer = result + " in 1.00s";
		assert.ok(serializeWithTestOutput([log(prefix + footer)]).endsWith(footer), result);
		assert.ok(serializeWithTestOutput([log("x".repeat(1999) + "\n" + footer, "codemode")]).endsWith(footer), result);
	}
	const slow = "=== 1 xpassed in 73.47s (0:01:13) ===";
	assert.ok(serializeWithTestOutput([log(prefix + slow)]).endsWith(slow));
});

test("обычные данные, видимый итог и чужие инструменты остаются в представлении Pi", () => {
	const messages = [log(tap), log(tap + prefix), log(prefix + tap, "read"), log(prefix + "проверка не окончена"),
		log(prefix + "текст # pass 1\n# fail 1"), log("# pass 1\n# fail 2\n[... 90 more characters truncated]")];
	assert.equal(serializeWithTestOutput(messages), serializeConversation(messages));
});

test("конец относится к своему результату, а не к следующему вызову", () => {
	const first = log(prefix + "# pass 2\n# fail 1\n# pass 3\n# fail 0");
	const second = log("Следующая команда");
	const text = inLanguage("en", () => serializeWithTestOutput([first, second]));
	assert.match(text, /Excerpt from the end of the same output\]\n# pass 3\n# fail 0\n\n\[Tool result\]: Следующая команда$/);
	assert.doesNotMatch(text, /# fail 1/);
});

test("итог перед ошибкой или отменой не выдаётся за окончание лога", () => {
	for (const tail of ["\nСледующая проверка не стартовала", "\n==> text 2/2 <==\nОшибка", "\nОтменено"]) {
		const messages = [log(prefix + tap + tail)];
		assert.equal(serializeWithTestOutput(messages), serializeConversation(messages));
	}
});

test("не отрываем успешные тесты от ошибки команды и не начинаем посреди строки", () => {
	const exit = "Command exited with code 1";
	const report = log(prefix + "# pass 2\n# fail 0\n# duration_ms 110.88\n\n" + exit);
	report.isError = true;
	const excerpt = serializeWithTestOutput([report]).slice(serializeConversation([report]).length);
	assert.ok(excerpt.includes("# fail 0"));
	assert.ok(excerpt.endsWith(exit));

	const text = "1 passed in 1.01s";
	const partial = [log(prefix + "пример: " + text.padStart(320, "=").replace(/=1 /, " 1 "))];
	assert.equal(serializeWithTestOutput(partial), serializeConversation(partial));
});

test("в составном выводе не переносим числа через пропуск другого блока", () => {
	const separate = [log(prefix + tap, "codemode")];
	assert.equal(serializeWithTestOutput(separate), serializeConversation(separate));
	const adjacent = [log(".".repeat(1999) + "\n# pass 1\n# fail 2\n", "codemode")];
	assert.ok(serializeWithTestOutput(adjacent).endsWith("# pass 1\n# fail 2"));
});

for (const tool of ["bash", "codemode"]) {
	test(tool + ": срез внутри отчёта не дублирует строки и не разрывает число", () => {
		for (const report of [tap, "=== 12 failed, 103 passed in 1.01s ===", "Ran 123 tests in 0.123s\r\n\r\nFAILED (failures=12)"]) {
			for (let visible = 1; visible < report.length; visible++) {
				const text = ".".repeat(1999 - visible) + "\n" + report;
				const messages = [log(text, tool)];
				assert.ok(!serializeConversation(messages).includes(report));
				assert.equal(serializeWithTestOutput(messages), "[Tool result]: " + text);
			}
		}
	});
}

test("в длинной серии место для дополнений ограничено, начало каждого лога остаётся", () => {
	const messages = Array.from({ length: 60 }, (_, i) => log(prefix + "# pass " + i + "\n# fail 0"));
	const text = serializeWithTestOutput(messages);
	assert.ok(text.length - serializeConversation(messages).length <= 2048);
	assert.equal(text.split("Первая ошибка").length - 1, messages.length);
	assert.ok(text.endsWith("# pass 59\n# fail 0"));
	assert.ok(!text.includes("# pass 0\n"));
});
