import { get } from "node:http";
import type { CompactModel } from "../compaction/compact-budget.js";

// Адрес не берём из ответа, настроек проекта или произвольного baseUrl модели.
const endpoint = "http://127.0.0.1:8317/v1";
type Route = CompactModel & { api?: string };
type Limits = { normal: number; maximum: number; output: number };
type Catalog = Map<string, Limits | null>;

const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && !!value && !Array.isArray(value);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** У CLIProxyAPI общая заготовка тоже получает slug, но не полный блок бюджета Codex. */
function limits(row: Record<string, unknown>): Limits | null {
	const { slug, display_name, model_messages, context_window: normal, max_context_window: maximum, max_tokens: output } = row;
	const name = typeof display_name === "string" ? display_name.toLowerCase().replaceAll(" ", "-") : "";
	if (typeof slug !== "string" || !/^gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*$/.test(slug) ||
		(name !== slug && name.replace(/^(gpt-\d+)\.0(?=-|$)/, "$1") !== slug) ||
		row.supported_in_api !== true || row.visibility !== "list" ||
		!record(model_messages) || !record(model_messages.token_budget) ||
		!positive(model_messages.token_budget.auto_compact_fallback_buffer_tokens)) return null;
	if (!positive(normal) || !positive(maximum) || !positive(output) || maximum < normal || output >= normal) return null;
	return { normal, maximum, output };
}

/** Храним только числа. Не принимаем первое совпадение при повторе имени. */
function parseCatalog(body: unknown): Catalog {
	if (!record(body) || !Array.isArray(body.models)) throw Error("invalid catalog");
	const entries: Catalog = new Map();
	for (const row of body.models) {
		if (!record(row) || typeof row.slug !== "string") continue;
		entries.set(row.slug, entries.has(row.slug) ? null : limits(row));
	}
	return entries;
}

/** Только локальный GET: без перенаправлений, повторов и передачи текста сессии. */
function download(): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const key = process.env.OPENAI_API_KEY;
		if (!key) throw Error("no key");
		const request = get(endpoint + "/models?client_version=", {
			agent: false, signal: AbortSignal.timeout(1500), headers: { Authorization: "Bearer " + key },
		}, response => {
			response.on("error", reject);
			if (response.statusCode !== 200) {
				response.destroy();
				reject(Error("unavailable"));
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			response.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > 4 * 1024 * 1024) response.destroy(Error("oversize"));
				else chunks.push(chunk);
			});
			response.on("end", () => {
				try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
				catch (error) { reject(error); }
			});
		});
		request.on("error", reject);
	});
}

const local = (model: Route) => model.provider === "openai" && model.api === "openai-responses" && model.baseUrl === endpoint;

/** Один снимок на загрузку расширения. Смена модели не переносит результат на другой маршрут. */
export function proxyCatalog(read = download) {
	let entries: Catalog | undefined;
	let pending: Promise<void> | undefined;
	let failed = false;
	return {
		start(models: readonly Route[]) {
			if (!models.some(local)) return;
			return pending ??= read().then(parseCatalog).then(result => { entries = result; }).catch(() => { failed = true; });
		},
		lookup(model: Route, registered?: Route) {
			if (!local(model)) return { reason: "other-route" };
			if (!registered || !local(registered) || registered.id !== model.id) return { reason: "route-mismatch" };
			if (!entries) return { reason: failed ? "unavailable" : "pending" };
			const row = entries.get(model.id);
			if (!row) return { reason: row === null ? "ambiguous" : "missing" };
			if (registered.contextWindow !== row.normal || registered.maxTokens !== row.output || model.maxTokens !== row.output)
				return { reason: "limits-mismatch" };
			return { reason: "CLIProxyAPI", window: row.maximum };
		},
	};
}
