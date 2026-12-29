import { test } from "node:test";
import assert from "node:assert/strict";
import { fakePi, type FakePi } from "../support/pi-fake.js";
import { RECORD } from "../../src/records.js";

async function status(h: FakePi, expected: RegExp) {
	await h.command("twin status");
	assert.match(h.notices.at(-1)!.text, expected);
}
const create = (h: FakePi) => h.runTool("create_goal", { objective: "Проверить сборку" });
const complete = (h: FakePi) => h.runTool("update_goal", { status: "complete", verification: "Сборка прошла" });

test("цель включает память сама; выключение только до следующей цели", async () => {
	const h = fakePi({ twin: true });
	await status(h, /twin=off/);
	await create(h);
	await status(h, /twin=on.*Goal/);
	await h.command("twin off");
	await status(h, /twin=off/);
	await complete(h);
	await create(h);
	await status(h, /twin=on.*Goal/);
	await complete(h);
	await status(h, /twin=off/);
});

test("ручной режим переживает завершение и перезагрузку, но не /new", async () => {
	const h = fakePi({ twin: true });
	await h.command("twin on");
	await create(h);
	await complete(h);
	await status(h, /twin=on.*вручную/);
	const fresh = fakePi({ twin: true, sessionId: h.ctx.sessionManager.getSessionId(), branch: h.ctx.sessionManager.getBranch() });
	await fresh.event("session_start", { reason: "reload" });
	await status(fresh, /twin=on/);
	fresh.setSessionId("new-session");
	await status(fresh, /twin=off/);
});

test("ручное включение во время цели сохраняет выбор, off его сбрасывает", async () => {
	const h = fakePi({ twin: true });
	await create(h);
	await h.command("twin on");
	await complete(h);
	await status(h, /twin=on/);
	await h.command("twin off");
	await status(h, /twin=off/);
});

test("без настройки цели работают по-прежнему и нет записи выбора", async () => {
	const h = fakePi();
	await create(h);
	await h.command("twin on");
	await status(h, /contextCompaction.twin/);
	assert.ok(!h.entries.some(e => e.type === RECORD.twinSwitch));
});

test("show читает последнюю сохранённую сводку ветки, а не черновик", async () => {
	const h = fakePi({ twin: true });
	await h.command("twin show");
	assert.match(h.notices.at(-1)!.text, /не было/);
	h.setBranch([{ id: "c", type: "compaction", summary: "Старая" },
		{ id: "d", type: "compaction", summary: "Переданная" },
		{ id: "e", type: "custom", customType: RECORD.observer, data: { summary: "Следующая" } }]);
	await h.command("twin show");
	assert.equal(h.notices.at(-1)!.text, "Переданная");
});
