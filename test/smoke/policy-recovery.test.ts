import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { compose } from "../../src/index.js";
import { COMPACT_CARD_TYPE, formatCompactCard, type SavedCompactCardData } from "../../src/compaction/card.js";

const usage = { input: 100, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 101, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const objective = "Проверить замену окна после отказа защитной проверки.";
const makeGoal = { objective, agreement: { owner_wants: objective, done_when: "Проверка прошла." }, self_decided: [] };
const hold = { action: "publish", status: "awaiting_user", phase: "Проверка", summary: "Окно заменено, работа продолжена.", nextStep: "Дождаться решения.", needUser: "Продолжить?" };
const SUMMARY = "## Цель\nПродолжить проверку.\n\n## Исходный запрос\nСохранить решение и закончить проверку.";
const POLICY_ERROR = "This content was flagged for possible cybersecurity risk.";

function response(message: AssistantMessage, delayMs = 0) {
 const stream = createAssistantMessageEventStream();
 const emit = () => {
  stream.push({ type: "start", partial: message });
  if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
  else stream.push({ type: "done", reason: "stop", message });
  stream.end();
 };
 if (delayMs > 0) setTimeout(emit, delayMs); else queueMicrotask(emit);
 return stream;
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<boolean> {
 const deadline = Date.now() + timeoutMs;
 while (Date.now() < deadline) {
  if (condition()) return true;
  await new Promise(resolve => setTimeout(resolve, 10));
 }
 return condition();
}

type Scenario = "recover" | "summary-refused" | "ordinary" | "twin";

async function runScenario(scenario: Scenario) {
 const cwd = await mkdtemp(join(tmpdir(), `policy-${scenario}-`));
 const agentDir = join(cwd, "agent");
 await mkdir(agentDir, { recursive: true });
 await writeFile(join(agentDir, "settings.json"), JSON.stringify({ contextCompaction: scenario === "twin" ? { twin: true } : { backupSummaryModel: "policy-probe/deepseek" } }));
 const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
 process.env.PI_CODING_AGENT_DIR = agentDir;
 const trace: string[] = [];
 let work = 0;
 let goal: ReturnType<typeof compose>["goal"] | undefined;
 const notices: string[] = [];
 const models = ["astra", "deepseek"].map(id => ({ id, name: id, reasoning: false, input: ["text" as const], cost: usage.cost, contextWindow: id === "astra" ? (scenario === "twin" ? 32000 : 272000) : 128000, maxTokens: 1024 }));
 const runtime = await ModelRuntime.create({ allowModelNetwork: false, modelsPath: null, credentials: new InMemoryCredentialStore() });
 const loader = new DefaultResourceLoader({ cwd, agentDir, noContextFiles: true, noExtensions: true, extensionFactories: [pi => {
  pi.registerProvider("policy-probe", { api: "policy-probe", baseUrl: "http://127.0.0.1:1", apiKey: "offline", models, streamSimple(model, context) {
   const messageUsage = scenario === "twin" ? { ...usage, input: 18000, totalTokens: 18100 } : usage;
   const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: messageUsage };
   const serialized = JSON.stringify(context);
   const isSummary = serialized.includes("context summarization assistant");
   const isObserver = !isSummary && serialized.includes("Веди рабочую память");
   trace.push(`${model.id}:${isObserver ? "observer" : isSummary ? "summary" : "work"}:${context.messages.length}`);
   if (isObserver) return response({ ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "twin-history", name: "append_history", arguments: { text: "Работа продолжается после отказа.", refs: [1] } }] });
   if (isSummary) {
    if (scenario === "summary-refused") return response({ ...base, stopReason: "error", errorMessage: POLICY_ERROR, content: [] });
    return response({ ...base, stopReason: "stop", content: [{ type: "text", text: SUMMARY }] });
   }
   const n = work++;
   if (scenario === "twin") {
    if (n === 0) return response({ ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "policy-create-goal", name: "create_goal", arguments: makeGoal }] });
    if (n === 1) return response({ ...base, stopReason: "stop", content: [{ type: "text", text: "Начало работы." }] });
    if (n === 2) return response({ ...base, stopReason: "error", errorMessage: POLICY_ERROR, content: [] }, 500);
    if (n === 3) return response({ ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "policy-hold", name: "report_goal_progress", arguments: hold }] });
    return response({ ...base, stopReason: "stop", content: [{ type: "text", text: "Продолжил работу." }] });
   }
   if (scenario === "ordinary") {
    if (n === 0) return response({ ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "policy-create-goal", name: "create_goal", arguments: makeGoal }] });
    if (n === 1) return response({ ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "policy-hold", name: "report_goal_progress", arguments: hold }] });
    return response({ ...base, stopReason: "stop", content: [{ type: "text", text: "Готово." }] });
   }
   if (n === 0) return response({ ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "policy-create-goal", name: "create_goal", arguments: makeGoal }] });
   if (n === 1) return response({ ...base, stopReason: "error", errorMessage: POLICY_ERROR, content: [] });
   if (n === 2) return response({ ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "policy-hold", name: "report_goal_progress", arguments: hold }] });
   return response({ ...base, stopReason: "stop", content: [{ type: "text", text: "Продолжил работу." }] });
  } });
  ({ goal } = compose(pi, { enabled: false, windowMs: 0, allowSwitch: false }));
 }] });
 await loader.reload();
 const manager = SessionManager.create(cwd, join(cwd, "sessions"));
 for (let i = 0; i < 3; i++) {
  manager.appendMessage({ role: "user", content: `Шаг ${i}: ${"Offline fixture ".repeat(scenario === "twin" ? 40 : 500)}`, timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", api: "policy-probe", provider: "policy-probe", model: "astra", stopReason: "stop", usage, content: [{ type: "text", text: `Готово ${i}` }], timestamp: Date.now() });
 }
 const astraModel = { ...models[0]!, provider: "policy-probe", api: "policy-probe", baseUrl: "http://127.0.0.1:1" };
 const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: astraModel, resourceLoader: loader, sessionManager: manager, noTools: "builtin", settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: true, reserveTokens: scenario === "twin" ? 1000 : 16384, keepRecentTokens: 100 } }) });
 try {
  await session.bindExtensions({ uiContext: new Proxy({ notify(message: string, kind?: string) { notices.push(kind + ":" + message); }, setStatus() {}, onTerminalInput() { return () => {}; } } as Partial<ExtensionUIContext>, { get(target, name) { return Reflect.get(target, name) ?? (() => {}); } }) as ExtensionUIContext, mode: "tui", abortHandler: () => { void session.abort(); }, onError(error) { notices.push("error:" + error.error); } });
  await session.prompt("Проверь восстановление.");
  if (scenario === "ordinary") {
   assert.ok(await waitFor(() => goal?.reports.getState().awaitingUser === true));
   await session.compact();
   await session.waitForIdle();
  } else if (scenario === "twin") {
   assert.ok(await waitFor(() => trace.filter(item => item.startsWith("astra:work")).length >= 5 && goal?.reports.getState().awaitingUser === true, 12000), JSON.stringify(trace));
   await new Promise(resolve => setTimeout(resolve, 80));
  } else if (scenario === "summary-refused") {
   assert.ok(await waitFor(() => trace.filter(item => item.startsWith("deepseek:summary")).length >= 3, 9000));
   await new Promise(resolve => setTimeout(resolve, 120));
  } else {
   assert.ok(await waitFor(() => trace.filter(item => item.startsWith("astra:work")).length >= 4 && goal?.reports.getState().awaitingUser === true));
   await new Promise(resolve => setTimeout(resolve, 80));
  }
  const cardEntry = manager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === COMPACT_CARD_TYPE);
  return {
   trace, notices, goal: goal?.getGoal(),
   awaitingUser: goal?.reports.getState().awaitingUser ?? false,
   model: session.model?.id,
   compactions: manager.getBranch().filter(entry => entry.type === "compaction").length,
   card: cardEntry?.type === "custom" ? cardEntry.data as SavedCompactCardData : undefined,
   astraWork: trace.filter(item => item.startsWith("astra:work")).length,
   deepseekSummary: trace.filter(item => item.startsWith("deepseek:summary")).length,
   astraSummary: trace.filter(item => item.startsWith("astra:summary")).length,
  };
 } finally {
  try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); } finally { session.dispose(); await rm(cwd, { recursive: true, force: true }); if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir; }
 }
}

test("настоящий SDK: policy-отказ на Astra меняет окно на DeepSeek и возвращает работу Astra", { timeout: 25000 }, async () => {
 const result = await runScenario("recover");
 assert.equal(result.goal?.status, "active", JSON.stringify(result));
 assert.ok(result.deepseekSummary >= 1 && result.astraSummary === 0, JSON.stringify(result));
 assert.equal(result.astraWork, 4);
 assert.equal(result.model, "astra");
 assert.equal(result.compactions, 1);
});

test("настоящий SDK: обычная сводка идёт через DeepSeek, не меняя активную модель", { timeout: 25000 }, async () => {
 const result = await runScenario("ordinary");
 assert.ok(result.awaitingUser, JSON.stringify(result));
 assert.ok(result.deepseekSummary >= 1 && result.astraSummary === 0, JSON.stringify(result));
 assert.equal(result.model, "astra");
 assert.equal(result.compactions, 1);
 assert.equal(result.astraWork, 3);
});

test("настоящий SDK: готовая сводка суммаризатора позволяет пережить policy-отказ без сводки на Astra", { timeout: 25000 }, async () => {
 const result = await runScenario("twin");
 assert.ok(result.awaitingUser, JSON.stringify(result));
 assert.ok(result.trace.some(item => item.startsWith("astra:observer")), JSON.stringify(result));
 assert.equal(result.deepseekSummary, 0, JSON.stringify(result));
 assert.equal(result.astraSummary, 0, JSON.stringify(result));
 assert.equal(result.astraWork, 5);
 assert.equal(result.model, "astra");
 assert.equal(result.compactions, 1);
 assert.ok(result.card?.kind === "observer" && result.card.observer);
 const card = formatCompactCard(result.card, "ru");
 assert.match(card.line, /^◆ Суммаризатор · запросов: [1-9]\d* · \$0\.0000 · .* → сводка .* · передача: \d+ ms$/);
 assert.ok(card.details.includes("модель суммаризатора: policy-probe/astra"));
});

test("настоящий SDK: повторный policy-отказ на модели сводки оставляет цель на паузе без новых ходов", { timeout: 20000 }, async () => {
 const result = await runScenario("summary-refused");
 assert.equal(result.goal?.status, "paused", JSON.stringify(result));
 assert.match(result.goal?.pause?.reason ?? "", /cybersecurity risk/);
 assert.ok(result.deepseekSummary >= 1 && result.astraSummary === 0, JSON.stringify(result));
 assert.equal(result.model, "astra");
 assert.equal(result.compactions, 0);
 assert.equal(result.astraWork, 2);
 assert.equal(result.awaitingUser, false);
});
