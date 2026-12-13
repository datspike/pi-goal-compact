import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createWindowMode } from "../../src/shell/window-mode.js";
import { proxyCatalog } from "../../src/shell/proxy-catalog.js";
import { asPi } from "../support/as-pi.js";

const route = { provider: "openai", api: "openai-responses", baseUrl: "http://127.0.0.1:8317/v1",
	id: "gpt-9-test", contextWindow: 272000, maxTokens: 128000 };
const row = { slug: route.id, display_name: "GPT 9.0 Test", supported_in_api: true, visibility: "list",
	context_window: 272000, max_context_window: 872000, max_tokens: 128000,
	model_messages: { token_budget: { auto_compact_fallback_buffer_tokens: 16384 } } };

test("одна загрузка: окно сводки и длинный режим используют один маршрут, ручная запись важнее", async () => {
	let reads = 0;
	const catalog = proxyCatalog(async () => { reads++; return { models: [row] }; });
	const ctx = asPi<ExtensionContext>({ model: route, modelRegistry: { find: () => route, getAll: () => [route] },
		sessionManager: { getEntries: () => [] } });
	const mode = createWindowMode(asPi({ appendEntry() {}, getThinkingLevel() {}, setThinkingLevel() {}, setModel: () => true }),
		ru => ru, [], catalog);
	await mode.restore(ctx);
	await catalog.start([route]);
	assert.equal(reads, 1);
	assert.equal(mode.policy(ctx).window, 272000);
	assert.deepEqual(mode.capability(ctx), { window: 872000, source: "CLIProxyAPI", outputLimitEnforced: false });
	await mode.select(ctx, "long-chat");
	assert.equal(mode.policy(ctx).window, 600000);
	const manual = createWindowMode(asPi({}), ru => ru,
		[{ provider: route.provider, model: route.id, baseUrl: route.baseUrl, contextWindow: 450000, source: "test" }], catalog);
	assert.equal(manual.capability(ctx).window, 450000);
	assert.match(manual.explanation(ctx), /ручная/);
});

test("полное имя GPT без суффикса допустимо, один лишь slug шаблона не подтверждает окно", async () => {
	for (const [id, display_name] of [["gpt-5.5", "GPT-5.5"], ["gpt-5", "GPT 5"], ["gpt-5", "GPT 5.0"], ["gpt-5.0", "GPT 5.0"]] as const) {
		const model = { ...route, id };
		const card = { ...row, slug: id, display_name };
		const catalog = proxyCatalog(async () => ({ models: [card] }));
		await catalog.start([model]);
		assert.equal(catalog.lookup(model, model).window, 872000, id);
		const fallback = proxyCatalog(async () => ({ models: [{ ...card, model_messages: { token_budget: {} } }] }));
		await fallback.start([model]);
		assert.equal(fallback.lookup(model, model).reason, "ambiguous");
	}
});

test("обычная заготовка, псевдоним, неоднозначность и неверные числа не расширяют окно", async () => {
	for (const models of [[], [row, row], [row, { slug: row.slug }], [{ ...row, model_messages: {} }],
		[{ ...row, display_name: "Other" }], [{ ...row, supported_in_api: false }],
		[{ ...row, max_tokens: 1 }], [{ ...row, max_context_window: 1 }], [{ ...row, max_context_window: Infinity }],
		[{ ...row, context_window: 500000 }], [{ ...row, max_context_window: "872000" }]]) {
		const catalog = proxyCatalog(async () => ({ models }));
		await catalog.start([route]);
		assert.equal(catalog.lookup(route, route).window, undefined);
	}
});

test("прямой Codex, другой адрес, другой API и временное окно Pi не подменяют данные реестра", async () => {
	const catalog = proxyCatalog(async () => ({ models: [row] }));
	const others = [{ ...route, provider: "openai-codex" }, { ...route, api: "other" }, { ...route, baseUrl: route.baseUrl + "/" }];
	assert.equal(catalog.start(others), undefined);
	await catalog.start([route]);
	for (const other of [...others, { ...route, id: "another" }, { ...route, maxTokens: 1 }]) {
		assert.equal(catalog.lookup(other, route).window, undefined);
		assert.equal(catalog.lookup(route, other).window, undefined);
	}
	assert.equal(catalog.lookup(route).window, undefined);
	assert.equal(catalog.lookup({ ...route, contextWindow: 600000 }, route).window, 872000);
});

test("пока нет данных и после отказа видна причина, остаётся окно Pi", async () => {
	for (const read of [async () => { throw Error("offline"); }, async () => ({ data: [] })]) {
		const catalog = proxyCatalog(read);
		const ctx = asPi<ExtensionContext>({ model: route, modelRegistry: { find: () => route } });
		const mode = createWindowMode(asPi({}), ru => ru, [], catalog);
		const pending = catalog.start([route]);
		assert.match(mode.explanation(ctx), /загружается/);
		assert.equal(mode.capability(ctx).window, 272000);
		await pending;
		assert.match(mode.explanation(ctx), /недоступен/);
		assert.equal(mode.capability(ctx).window, 272000);
	}
});
