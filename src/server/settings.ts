import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { DurableFileWriter } from "./durable-file.js";
import type { WmuxSettings } from "./types.js";
import {
  AGY_AUTO_HIBERNATE_HOURS,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_COLOR_SCHEME_IDS,
  type AgyAutoHibernateHours,
  type InactiveTabStreaming,
  type TerminalColorSchemeId,
  type TerminalScrollMode,
  type TuiFrameRate,
} from "../shared/protocol.js";

const defaultPath = (): string => path.join(os.homedir(), ".wmux", "settings.json");
export const CURRENT_SETTINGS_SCHEMA_VERSION = 10;

const persistedSettingsSchema = z.object({
  schemaVersion: z.literal(CURRENT_SETTINGS_SCHEMA_VERSION),
  terminalFontSize: z.unknown().optional(),
  terminalScrollbackRows: z.unknown().optional(),
  colorScheme: z.unknown().optional(),
  inactiveTabStreaming: z.unknown().optional(),
  tuiFrameRate: z.unknown().optional(),
  terminalScrollMode: z.unknown().optional(),
  groupSidebarSessionsByHost: z.unknown().optional(),
  singleClickInternalLinks: z.unknown().optional(),
  agyAutoHibernateHours: z.unknown().optional(),
  machineAliases: z.unknown().optional(),
  collapsedWorkspaceIds: z.unknown().optional(),
  favoriteWorkspaceIds: z.unknown().optional(),
}).strict();

export const defaultSettings: WmuxSettings = {
  terminalFontSize: 14,
  terminalScrollbackRows: 10_000,
  colorScheme: "flock",
  inactiveTabStreaming: "suspend",
  tuiFrameRate: 15,
  terminalScrollMode: "batched",
  groupSidebarSessionsByHost: true,
  singleClickInternalLinks: false,
  agyAutoHibernateHours: 0,
  machineAliases: {},
  collapsedWorkspaceIds: [],
  favoriteWorkspaceIds: [],
};

export class SettingsStore extends EventEmitter {
  private settings: WmuxSettings;
  // The newest settings known to be on disk, restored when a later write fails.
  private persisted: WmuxSettings;
  private readonly writer: DurableFileWriter;
  private readonly defaults: WmuxSettings;

  constructor(
    private readonly filePath: string = process.env.WMUX_SETTINGS_PATH ?? defaultPath(),
    configuredDefaults: Partial<Pick<WmuxSettings, "terminalFontSize">> = {},
  ) {
    super();
    this.defaults = {
      ...defaultSettings,
      terminalFontSize: clampFontSize(configuredDefaults.terminalFontSize),
    };
    this.writer = new DurableFileWriter(filePath, { backupPath: this.backupPath() });
    this.settings = this.load();
    this.writer.writeSync(this.serialize(this.settings));
    this.persisted = this.settings;
  }

  snapshot(): WmuxSettings {
    return structuredClone(this.settings);
  }

  defaultsSnapshot(): WmuxSettings {
    return structuredClone(this.defaults);
  }

  /**
   * Applies the change in memory at once, then resolves after it is durable.
   * The disk write runs in the background, so a slow fsync never stalls the
   * event loop; a failed write restores the last durable settings.
   */
  async update(input: Partial<WmuxSettings>): Promise<WmuxSettings> {
    const next = normalizeSettings({
      terminalFontSize: input.terminalFontSize ?? this.settings.terminalFontSize,
      terminalScrollbackRows: input.terminalScrollbackRows ?? this.settings.terminalScrollbackRows,
      colorScheme: input.colorScheme ?? this.settings.colorScheme,
      inactiveTabStreaming: input.inactiveTabStreaming ?? this.settings.inactiveTabStreaming,
      tuiFrameRate: input.tuiFrameRate ?? this.settings.tuiFrameRate,
      terminalScrollMode: input.terminalScrollMode ?? this.settings.terminalScrollMode,
      groupSidebarSessionsByHost: input.groupSidebarSessionsByHost ?? this.settings.groupSidebarSessionsByHost,
      singleClickInternalLinks: input.singleClickInternalLinks ?? this.settings.singleClickInternalLinks,
      agyAutoHibernateHours: input.agyAutoHibernateHours ?? this.settings.agyAutoHibernateHours,
      machineAliases: input.machineAliases ?? this.settings.machineAliases,
      collapsedWorkspaceIds: input.collapsedWorkspaceIds ?? this.settings.collapsedWorkspaceIds,
      favoriteWorkspaceIds: input.favoriteWorkspaceIds ?? this.settings.favoriteWorkspaceIds,
    }, this.defaults.terminalFontSize);
    this.settings = next;
    let written: WmuxSettings | undefined;
    try {
      await this.writer.write(() => {
        written = this.settings;
        return this.serialize(written);
      });
    } catch (error) {
      // Roll back unless a later update already replaced this one; that update reports its own outcome.
      if (this.settings === next) this.settings = this.persisted;
      throw error;
    }
    if (written) this.persisted = written;
    this.emit("change");
    return this.snapshot();
  }

  /** Resolves once no background settings write is queued or in flight. */
  whenPersistenceIdle(): Promise<void> {
    return this.writer.whenIdle();
  }

  private serialize(settings: WmuxSettings): string {
    return JSON.stringify({ schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION, ...settings }, null, 2);
  }

  private load(): WmuxSettings {
    if (fs.existsSync(this.filePath)) {
      const settings = this.tryLoad(this.filePath);
      if (settings) return settings;
      this.quarantine(this.filePath);
    }
    if (fs.existsSync(this.backupPath())) {
      const settings = this.tryLoad(this.backupPath());
      if (settings) {
        console.error(`wmux: recovered settings from ${this.backupPath()}`);
        return settings;
      }
      this.quarantine(this.backupPath());
    }
    return this.defaults;
  }

  private tryLoad(filePath: string): WmuxSettings | null {
    try {
      const input = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      if (!input || typeof input !== "object" || Array.isArray(input)) return null;
      const record = input as Record<string, unknown>;
      const version = record.schemaVersion;
      if (typeof version === "number" && Number.isInteger(version) && version > CURRENT_SETTINGS_SCHEMA_VERSION) {
        throw new Error(
          `settings schema ${version} is newer than this wmux build supports (${CURRENT_SETTINGS_SCHEMA_VERSION})`,
        );
      }
      const candidate = version === undefined || version === 1 || version === 2 || version === 3 || version === 4 || version === 5 || version === 6 || version === 7 || version === 8 || version === 9
        ? { ...record, schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION, colorScheme: record.colorScheme ?? defaultSettings.colorScheme }
        : record;
      const parsed = persistedSettingsSchema.parse(candidate);
      return normalizeSettings(parsed, this.defaults.terminalFontSize);
    } catch (error) {
      if (error instanceof Error && error.message.includes("newer than this wmux build supports")) throw error;
      return null;
    }
  }

  private backupPath(): string {
    return `${this.filePath}.bak`;
  }

  private quarantine(filePath: string): void {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const quarantinePath = `${filePath}.corrupt-${stamp}`;
      fs.renameSync(filePath, quarantinePath);
      console.error(`wmux: unreadable settings file quarantined to ${quarantinePath}`);
    } catch (error) {
      console.error(`wmux: failed to quarantine unreadable settings file: ${error instanceof Error ? error.message : error}`);
    }
  }
}

const normalizeSettings = (input: {
  terminalFontSize?: unknown;
  terminalScrollbackRows?: unknown;
  colorScheme?: unknown;
  inactiveTabStreaming?: unknown;
  tuiFrameRate?: unknown;
  terminalScrollMode?: unknown;
  groupSidebarSessionsByHost?: unknown;
  singleClickInternalLinks?: unknown;
  agyAutoHibernateHours?: unknown;
  machineAliases?: unknown;
  collapsedWorkspaceIds?: unknown;
  favoriteWorkspaceIds?: unknown;
}, terminalFontSizeFallback = defaultSettings.terminalFontSize): WmuxSettings => ({
  terminalFontSize: clampFontSize(input.terminalFontSize, terminalFontSizeFallback),
  terminalScrollbackRows: clampScrollbackRows(input.terminalScrollbackRows),
  colorScheme: cleanColorScheme(input.colorScheme),
  inactiveTabStreaming: cleanInactiveTabStreaming(input.inactiveTabStreaming),
  tuiFrameRate: cleanTuiFrameRate(input.tuiFrameRate),
  terminalScrollMode: cleanTerminalScrollMode(input.terminalScrollMode),
  groupSidebarSessionsByHost: typeof input.groupSidebarSessionsByHost === "boolean"
    ? input.groupSidebarSessionsByHost
    : defaultSettings.groupSidebarSessionsByHost,
  singleClickInternalLinks: typeof input.singleClickInternalLinks === "boolean"
    ? input.singleClickInternalLinks
    : defaultSettings.singleClickInternalLinks,
  agyAutoHibernateHours: cleanAgyAutoHibernateHours(input.agyAutoHibernateHours),
  machineAliases: cleanAliases(input.machineAliases),
  collapsedWorkspaceIds: cleanWorkspaceIds(input.collapsedWorkspaceIds),
  favoriteWorkspaceIds: cleanWorkspaceIds(input.favoriteWorkspaceIds),
});

const colorSchemeIds = new Set<string>(TERMINAL_COLOR_SCHEME_IDS);

const cleanColorScheme = (value: unknown): TerminalColorSchemeId =>
  typeof value === "string" && colorSchemeIds.has(value)
    ? value as TerminalColorSchemeId
    : defaultSettings.colorScheme;

const cleanInactiveTabStreaming = (value: unknown): InactiveTabStreaming =>
  value === "live" || value === "suspend" ? value : defaultSettings.inactiveTabStreaming;

const cleanTuiFrameRate = (value: unknown): TuiFrameRate =>
  value === 15 || value === 30 || value === 60 ? value : defaultSettings.tuiFrameRate;

const cleanTerminalScrollMode = (value: unknown): TerminalScrollMode =>
  value === "batched" || value === "immediate" ? value : defaultSettings.terminalScrollMode;

const agyAutoHibernateHourValues = new Set<number>(AGY_AUTO_HIBERNATE_HOURS);

const cleanAgyAutoHibernateHours = (value: unknown): AgyAutoHibernateHours =>
  typeof value === "number" && agyAutoHibernateHourValues.has(value)
    ? value as AgyAutoHibernateHours
    : defaultSettings.agyAutoHibernateHours;

const clampFontSize = (value: unknown, fallback = defaultSettings.terminalFontSize): number => {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, Math.round(numeric)));
};

const clampScrollbackRows = (value: unknown): number => {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : defaultSettings.terminalScrollbackRows;
  return Math.min(200_000, Math.max(1_000, Math.round(numeric)));
};

const cleanAliases = (aliases: unknown): Record<string, string> => {
  if (!aliases || typeof aliases !== "object" || Array.isArray(aliases)) return {};
  const cleaned: Record<string, string> = {};
  for (const [machineId, alias] of Object.entries(aliases)) {
    if (typeof alias !== "string") continue;
    const key = machineId.replace(/\s+/g, "").slice(0, 80);
    const value = alias.replace(/\s+/g, " ").trim().slice(0, 40);
    if (key && value) cleaned[key] = value;
  }
  return cleaned;
};

const cleanWorkspaceIds = (value: unknown): string[] => Array.isArray(value)
  ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 120))]
  : [];
