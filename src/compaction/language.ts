import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { validateCompactCapabilityOverrides, type CompactCapabilityOverride } from "./compact-budget.js";

import type { Language } from "../language.js";

export type SummaryLanguage = Language;
export type SummarySettings = { twin?: boolean; summaryLanguage: SummaryLanguage; appendCompaction: boolean; localProxyCatalog?: boolean; compactCapabilities?: CompactCapabilityOverride[]; backupSummaryModel?: string };

/** Reads and validates the session's global summary preferences once at extension load. */
export function loadSummarySettings(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")): SummarySettings {
	const defaults: SummarySettings = { summaryLanguage: "ru", appendCompaction: true };
	let text: string;
	try {
		text = readFileSync(join(agentDir, "settings.json"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
		throw error;
	}
	const settings: unknown = JSON.parse(text);
	if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Pi settings must be an object");
	const config = (settings as Record<string, unknown>).contextCompaction;
	if (config === undefined) return defaults;
	if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("contextCompaction must be an object");
	// `language` — ключ нового расширения; `summaryLanguage` остался от прежнего и читается, если нового нет.
	const record = config as Record<string, unknown>;
	const key = "language" in record ? "language" : "summaryLanguage";
	const { [key]: language = "ru", appendCompaction = true, backupSummaryModel } = record;
	if (language !== "ru" && language !== "en") throw new Error(`contextCompaction.${key} must be ru or en`);
	if (typeof appendCompaction !== "boolean") throw new Error("contextCompaction.appendCompaction must be a boolean");
	if (record.twin !== undefined && typeof record.twin !== "boolean") throw new Error("contextCompaction.twin must be a boolean");
	if (backupSummaryModel !== undefined && (typeof backupSummaryModel !== "string" || !/^[^/\s]+\/[^\s]+$/.test(backupSummaryModel))) throw new Error("contextCompaction.backupSummaryModel must be provider/model");
	const settingsBase = { ...(record.twin === true ? { twin: true } : {}), summaryLanguage: language, appendCompaction, ...(record.localProxyCatalog === true ? { localProxyCatalog: true } : {}), ...(typeof backupSummaryModel === "string" ? { backupSummaryModel } : {}) } as const;
	if (!("compactCapabilities" in config)) return settingsBase;
	const compactCapabilities = validateCompactCapabilityOverrides((config as Record<string, unknown>).compactCapabilities);
	return { ...settingsBase, compactCapabilities };
}

/** Retains the original language-only API for callers. */
export function loadSummaryLanguage(agentDir?: string): SummaryLanguage {
	return loadSummarySettings(agentDir).summaryLanguage;
}