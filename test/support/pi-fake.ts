import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext, RegisteredCommand, ToolDefinition } from "@earendil-works/pi-coding-agent";
import extension from "../../src/index.js";
import { asPi } from "./as-pi.js";
import { withAgreementDefaults } from "./agreement-defaults.js";

/** Запись ветки в подделке: тест задаёт только нужные поля. */
export type FakeEntry = { id: string; type: string; [field: string]: unknown };
type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = Omit<RegisteredCommand, "sourceInfo"> & { source: string };
type FakeModel = { provider: string; id: string; api?: string; baseUrl?: string; contextWindow: number; maxTokens?: number };

export interface FakeOptions {
  twin?: boolean;
  keepRecentTokens?: number;
  branch?: FakeEntry[];
  sessionId?: string;
  checkpointCompactContinue?: boolean;
  setModelResult?: boolean;
  setModelResults?: Array<boolean | "reject">;
  emitModelSelect?: boolean;
  thinkingLevel?: string;
  modelSwitchThinkingLevel?: string;
  language?: "ru" | "en";
  modelProvider?: string;
  modelId?: string;
  registryContextWindow?: number;
  compactCapabilities?: Array<{ provider: string; model: string; baseUrl: string; contextWindow: number; source: string }>;
  registryTiers?: Array<{ inputTokensAbove: number }>;
  models?: Model<Api>[];
  hasAuth?: boolean;
  contextTokens?: number | null;
  projectionText?: string;
  /** Ответ сводчика в подделке: без него сжатие в fake всегда завершается ошибкой модели. */
  complete?: (model: unknown, context: unknown, requestOptions?: unknown) => Promise<unknown>;
}

let sequence = 0;

/**
 * Поддельный Pi для тестов обвязки: держит обработчики, журнал ветки и
 * отправленные сообщения. Записи appendEntry сразу попадают в ветку, как в Pi.
 */
export function fakePi(options: FakeOptions = {}) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const busListeners = new Map<string, Array<(data: unknown) => void>>();
  const renderers = new Map<string, Parameters<ExtensionAPI["registerEntryRenderer"]>[1]>();
  const tools = new Map<string, ToolDefinition>();
  // Объявленный модели набор: как в Pi, регистрация включает инструмент, если не задано defaultActive: false.
  const activeTools = new Set<string>();
  let idle = false;
  let branch: FakeEntry[] = options.branch ?? [{ id: "user-1", type: "message", message: { role: "user", content: "Начать работу" } }];
  let sessionId = options.sessionId ?? `session-${++sequence}`;
  let thinkingLevel = options.thinkingLevel ?? "low";
  let modelBarrier: (() => Promise<void>) | undefined;
  let pending = false;
  const entries: Array<{ type: string; data: unknown }> = [];
  const compactOptions: Array<Parameters<ExtensionContext["compact"]>[0]> = [];
  const sent: Array<{ message: Parameters<ExtensionAPI["sendMessage"]>[0]; options: Parameters<ExtensionAPI["sendMessage"]>[1] }> = [];
  const setModelCalls: Array<Model<Api>> = [];
  const notices: Array<{ text: string; level: string }> = [];
  // Рабочая строка Pi: по ней видно, что идёт сжатие, а не обычная генерация.
  const workingMessages: string[] = [];
  const footers: string[] = [];
  let aborts = 0;
  const provider = options.modelProvider ?? "openai";
  const id = options.modelId ?? "gpt-5.6-sol";
  const registryEntry = { provider, id, contextWindow: options.registryContextWindow ?? 600_000, cost: { tiers: options.registryTiers ?? [{ inputTokensAbove: options.registryContextWindow ?? 600_000 }] } };
  const initialModel: FakeModel = { provider, id, api: "openai-responses", baseUrl: "http://127.0.0.1:1", contextWindow: 272_000, maxTokens: 128_000 };
  const noSignal = (): AbortSignal | undefined => undefined;
  const ctx = {
    cwd: "/tmp/goal-compact-test",
    signal: noSignal(),
    hasUI: true,
    mode: "tui",
    scopedModels: [],
    ui: { notify(text: string, level: string) { notices.push({ text, level }); }, setStatus(_key: string, value?: string) { footers.push(value ?? ""); }, setWorkingMessage(text?: string) { if (text) workingMessages.push(text); }, setWorkingVisible() {}, onTerminalInput: () => () => {} },
    model: initialModel,
    modelRegistry: {
      getAll: () => [registryEntry, ...(options.models ?? [])],
      getAvailable: () => options.models ?? [],
      hasConfiguredAuth: () => options.hasAuth !== false,
      find: (p: string, m: string) => options.models?.find(model => model.provider === p && model.id === m) ?? (p === provider && m === id ? registryEntry : undefined),
      // Захват запроса append в подделке недоступен: маршрута нет, и сжатие честно отказывается.
      getProvider: () => undefined,
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => undefined,
      registerProvider: () => {},
      unregisterProvider: () => {},
      // Сводку в подделке пишет тот же ответ, что и в настоящем Pi: расширение берёт его через complete.
      complete: async (model: unknown, context: unknown, requestOptions: unknown) => options.complete
        ? options.complete(model, context, requestOptions)
        : {
            role: "assistant", content: [{ type: "text", text: "## Цель\nДовести проверку\n\n## Исходный запрос\nПродолжить проверку." }],
            stopReason: "stop",
            usage: { input: 250_000, output: 1_200, cacheRead: 200_000, cacheWrite: 0, totalTokens: 251_200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
          },
    },
    sessionManager: { getHeader: () => null, getEntries: () => branch, getBranch: () => branch, getSessionId: () => sessionId, getSessionFile: () => undefined,
      buildSessionProjection: () => ({ messages: [{ role: "user", content: options.projectionText ?? "fixture", timestamp: 0 }] }),
    },
    getSystemPrompt: () => "fixture system",
    getContextUsage: (): { tokens: number | null; contextWindow: number; percent: number } => ({ tokens: options.contextTokens === undefined ? 1_000 : options.contextTokens, contextWindow: ctx.model.contextWindow, percent: 1 }),
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    abort() { aborts++; },
    compact(value?: Parameters<ExtensionContext["compact"]>[0]) { compactOptions.push(value); },
  };
  const pi = {
    registerTool(value: ToolDefinition) { tools.set(value.name, value); if (value.defaultActive !== false) activeTools.add(value.name); },
    getSettings() { return { compaction: { keepRecentTokens: options.keepRecentTokens } }; },
    getActiveTools() { return [...activeTools]; },
    setActiveTools(names: string[]) { activeTools.clear(); for (const name of names) if (tools.has(name)) activeTools.add(name); },
    registerCommand(name: string, value: Omit<RegisteredCommand, "name" | "sourceInfo">) {
      if (commands.has(name)) throw new Error(`вторая команда ${name}`);
      commands.set(name, { name, source: "extension", ...value });
    },
    getCommands() { return [...commands.values()]; },
    getAllTools() { return [...tools.keys()].map((name) => ({ name })); },
    // Как в Pi: обработчики одного события вызываются по порядку регистрации на одном объекте события.
    on(name: string, value: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), value]); },
    events: {
      on(name: string, listener: (data: unknown) => void) {
        busListeners.set(name, [...(busListeners.get(name) ?? []), listener]);
        return () => busListeners.set(name, (busListeners.get(name) ?? []).filter((item) => item !== listener));
      },
      emit(name: string, data: unknown) { for (const listener of busListeners.get(name) ?? []) listener(data); },
    },
    registerEntryRenderer(type: string, renderer: Parameters<ExtensionAPI["registerEntryRenderer"]>[1]) { renderers.set(type, renderer); },
    appendEntry(type: string, data?: unknown) {
      entries.push({ type, data });
      branch = [...branch, { id: `append-${entries.length}`, type: "custom", customType: type, data }];
    },
    async setModel(next: Model<Api>) {
      setModelCalls.push(next);
      const result = options.setModelResults?.shift() ?? options.setModelResult ?? true;
      if (result === false) return false;
      ctx.model = next;
      await modelBarrier?.();
      if (options.emitModelSelect) await emit("model_select", {}, ctx);
      if (result === "reject") throw new Error("session transcript write failed");
      if (options.modelSwitchThinkingLevel) thinkingLevel = options.modelSwitchThinkingLevel;
      return true;
    },
    getThinkingLevel() { return thinkingLevel; },
    setThinkingLevel(value: string) { thinkingLevel = value; },
    sendMessage(message: Parameters<ExtensionAPI["sendMessage"]>[0], sendOptions?: Parameters<ExtensionAPI["sendMessage"]>[1]) { sent.push({ message, options: sendOptions }); },
  };
  // Результат — последний непустой ответ; `context` передаёт сообщения дальше по цепочке, как Pi.
  async function emit(name: string, event: unknown, context: unknown): Promise<unknown> {
    let result: unknown;
    for (const handler of handlers.get(name) ?? []) {
      const value = await handler(event, context);
      if (value === undefined) continue;
      result = value;
      if (name === "context" && isRecord(value) && value.messages) event = { ...(isRecord(event) ? event : {}), messages: value.messages };
    }
    return result;
  }
  const agentDir = mkdtempSync(join(tmpdir(), "goal-compact-test-profile-"));
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ contextCompaction: { summaryLanguage: options.language ?? "ru", compactCapabilities: options.compactCapabilities, twin: options.twin } }));
    if (options.checkpointCompactContinue !== undefined) writeFileSync(join(agentDir, "goal-reports.json"), JSON.stringify({ features: { checkpointCompactContinue: options.checkpointCompactContinue } }));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    extension(asPi<ExtensionAPI>(pi));
  } finally {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
  return {
    ctx, context: asPi<ExtensionContext>(ctx), tools, activeTools, commands, entries, renderers, compactOptions, sent, notices, footers, setModelCalls,
    /** Команда `/context` с аргументами; контекст по умолчанию — подделка Pi. */
    async command(args: string, context: object = ctx) {
      const handler = commands.get("context")?.handler;
      if (!handler) throw new Error("команда context не зарегистрирована");
      await handler(args, asPi<ExtensionCommandContext>(context));
    },
    /** Вызывает инструмент как модель и отдаёт текст и детали ответа. */
    async runTool(name: string, params: unknown, id = "call", context: object = ctx) {
      const execute = () => this.tool(name).execute(id, withAgreementDefaults(name, params), undefined, undefined, asPi<ExtensionToolContext>(context));
      // Первую попытку закрытия, которая возвращает договорённость (Д3), обвязка проходит за прежние тесты.
      const result = name !== "update_goal" ? await execute() : await execute().catch((error: unknown) => {
        if (error instanceof Error && error.message.includes("\"agreement_check\"")) return execute();
        throw error;
      });
      const text = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
      return { text, details: isRecord(result.details) ? result.details : {}, result };
    },
    get aborts() { return aborts; },
    get workingMessages() { return workingMessages; },
    get thinkingLevel() { return thinkingLevel; },
    tool(name: string) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`нет инструмента ${name}`);
      return tool;
    },
    setModelBarrier(value: () => Promise<void>) { modelBarrier = value; },
    setPending(value: boolean) { pending = value; },
    setBranch(value: FakeEntry[]) { branch = value; },
    setSessionId(value: string) { sessionId = value; },
    audits(origin?: string) { return entries.flatMap((entry) => entry.type === "goal-compact-audit" && isRecord(entry.data) && (!origin || entry.data.origin === origin) ? [entry.data] : []); },
    async flush() { await new Promise<void>((resolve) => setImmediate(resolve)); },
    async event(name: string, event: unknown = {}, context: unknown = ctx) { return emit(name, event, context); },
    async settle(isNowIdle = true, aborted = false) { idle = isNowIdle; return emit("agent_settled", { aborted }, ctx); },
    emitBus(name: string, data: unknown) { pi.events.emit(name, data); },
  };
}

export type FakePi = ReturnType<typeof fakePi>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
