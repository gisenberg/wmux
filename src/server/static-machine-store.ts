import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configSchema, machineSchema } from "./config.js";
import { DurableFileWriter } from "./durable-file.js";
import { sessionAgentOriginForEndpoint } from "./session-agent-origin.js";
import type { MachineConfig } from "./types.js";

const defaultPath = (): string => path.join(os.homedir(), ".wmux", "config.json");

const editableKeys = new Set([
  "id",
  "name",
  "kind",
  "platform",
  "host",
  "user",
  "port",
  "shell",
  "cwd",
  "command",
  "sessionBackend",
  "loadPowerShellProfile",
  "agentUrl",
  "agentPort",
  "stream",
]);
const editableStreamKeys = new Set(["provider", "gatewayUrl", "gatewayOpenUrl"]);

export interface StaticMachineDeleteHooks {
  assertRemovable?: () => void;
  withdraw?: (remaining: MachineConfig[]) => void;
  restore?: (machines: MachineConfig[]) => void;
}

export class StaticMachineStoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export class StaticMachineStore extends EventEmitter {
  private machines: MachineConfig[];
  private baseConfig: Record<string, unknown>;
  private readonly writer: DurableFileWriter;
  // Mutations run one at a time against the committed catalog, so concurrent
  // edits cannot lose each other and memory only ever reflects durable data.
  private transactions: Promise<unknown> = Promise.resolve();

  constructor(
    initialMachines: MachineConfig[],
    private readonly filePath: string = process.env.WMUX_MANAGED_CONFIG_PATH ?? defaultPath(),
  ) {
    super();
    this.machines = initialMachines.map(cleanStaticMachine);
    this.baseConfig = this.loadBaseConfig();
    this.writer = new DurableFileWriter(filePath, {
      backupPath: `${filePath}.bak`,
      directoryMode: 0o700,
      // Never replace a hand-edited config that no longer validates.
      checkPrevious: (contents) => { configSchema.parse(JSON.parse(contents.toString("utf8")) as unknown); },
    });
  }

  snapshot(): MachineConfig[] {
    return structuredClone(this.machines);
  }

  publicSnapshot(): ManagedStaticMachine[] {
    return this.machines.map(publicMachine);
  }

  /** Resolves after the new catalog is durable. */
  create(input: unknown): Promise<MachineConfig> {
    return this.transact(() => {
      const machine = parseEditableMachine(input);
      if (this.machines.some((candidate) => candidate.id === machine.id)) {
        throw new StaticMachineStoreError(409, "machine_id_exists");
      }
      return { machines: [...this.machines, machine], result: structuredClone(machine) };
    });
  }

  /** Resolves after the new catalog is durable. */
  update(id: string, input: unknown): Promise<MachineConfig> {
    return this.transact(() => this.prepareUpdate(id, input));
  }

  private prepareUpdate(id: string, input: unknown): { machines: MachineConfig[]; result: MachineConfig } {
    const index = this.machines.findIndex((machine) => machine.id === id);
    if (index < 0) throw new StaticMachineStoreError(404, "unknown_static_machine");
    const existing = this.machines[index];
    const parsed = parseEditableMachine(input);
    if (parsed.id !== id) throw new StaticMachineStoreError(409, "machine_id_immutable");
    if (
      existing.agentToken
      && sessionAgentOriginForEndpoint(existing) !== sessionAgentOriginForEndpoint(parsed)
    ) {
      throw new StaticMachineStoreError(409, "agent_endpoint_immutable_with_token");
    }
    const machine: MachineConfig = {
      ...parsed,
      agentToken: existing.agentToken,
      stream: parsed.stream
        ? {
            ...parsed.stream,
            gatewayToken: existing.stream?.gatewayToken,
          }
        : undefined,
    };
    const next = [...this.machines];
    next[index] = machine;
    return { machines: next, result: structuredClone(machine) };
  }

  /**
   * Resolves after the new catalog is durable. Inside the serialized
   * transaction and in one synchronous step, `assertRemovable` checks that
   * nothing uses the machine and `withdraw` stops new panes from targeting it,
   * so nothing can start using it while the write is in flight; `restore`
   * undoes the withdrawal if the write fails.
   */
  delete(id: string, hooks: StaticMachineDeleteHooks = {}): Promise<boolean> {
    return this.transact(() => {
      hooks.assertRemovable?.();
      const next = this.machines.filter((machine) => machine.id !== id);
      if (next.length === this.machines.length) return { result: false };
      hooks.withdraw?.(structuredClone(next));
      return {
        machines: next,
        result: true,
        rollback: () => hooks.restore?.(this.snapshot()),
      };
    });
  }

  private transact<T>(prepare: () => { machines?: MachineConfig[]; result: T; rollback?: () => void }): Promise<T> {
    const run = this.transactions.then(async () => {
      const { machines, result, rollback } = prepare();
      if (machines) {
        try {
          await this.replace(machines);
        } catch (error) {
          rollback?.();
          throw error;
        }
      }
      return result;
    });
    this.transactions = run.catch(() => undefined);
    return run;
  }

  private async replace(machines: MachineConfig[]): Promise<void> {
    const parsed = configSchema.safeParse({
      ...this.baseConfig,
      managedMachineCatalog: true,
      machines,
      localMachine: false,
    });
    if (!parsed.success) throw new StaticMachineStoreError(400, "invalid_machine");
    const cleaned = machines.map(cleanStaticMachine);
    const payload = {
      ...this.baseConfig,
      managedMachineCatalog: true,
      localMachine: false,
      machines: cleaned,
    };
    configSchema.parse(payload);
    await this.writer.write(() => `${JSON.stringify(payload, null, 2)}\n`);
    this.machines = cleaned;
    this.emit("change", this.snapshot());
  }

  private loadBaseConfig(): Record<string, unknown> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const input = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new Error("managed config must be a JSON object");
      }
      const parsed = configSchema.safeParse(input);
      if (!parsed.success) throw new Error("managed config failed validation");
      const { machines: _machines, localMachine: _localMachine, ...rest } =
        input as Record<string, unknown>;
      return rest;
    } catch (error) {
      throw new Error(
        `wmux managed config is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export interface ManagedStaticMachine extends Omit<
  MachineConfig,
  "agentToken" | "stream" | "source" | "registeredAt" | "lastSeenAt" | "expiresAt" | "online"
> {
  stream?: Omit<NonNullable<MachineConfig["stream"]>, "gatewayToken">;
  hasAgentToken: boolean;
  hasGatewayToken: boolean;
}

const publicMachine = (machine: MachineConfig): ManagedStaticMachine => {
  const {
    agentToken,
    source: _source,
    registeredAt: _registeredAt,
    lastSeenAt: _lastSeenAt,
    expiresAt: _expiresAt,
    online: _online,
    stream,
    ...safe
  } = machine;
  const { gatewayToken, ...publicStream } = stream ?? {};
  return {
    ...structuredClone(safe),
    stream: stream ? structuredClone(publicStream) : undefined,
    hasAgentToken: Boolean(agentToken),
    hasGatewayToken: Boolean(gatewayToken),
  };
};

const cleanStaticMachine = (machine: MachineConfig): MachineConfig => {
  const {
    source: _source,
    registeredAt: _registeredAt,
    lastSeenAt: _lastSeenAt,
    expiresAt: _expiresAt,
    online: _online,
    ...staticMachine
  } = machine;
  return structuredClone(staticMachine);
};

const parseEditableMachine = (input: unknown): MachineConfig => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new StaticMachineStoreError(400, "invalid_machine");
  }
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => !editableKeys.has(key))) {
    throw new StaticMachineStoreError(400, "unsupported_machine_field");
  }
  if (record.stream !== undefined) {
    if (!record.stream || typeof record.stream !== "object" || Array.isArray(record.stream)) {
      throw new StaticMachineStoreError(400, "invalid_machine");
    }
    if (Object.keys(record.stream as Record<string, unknown>).some((key) => !editableStreamKeys.has(key))) {
      throw new StaticMachineStoreError(400, "unsupported_machine_field");
    }
  }
  const parsed = machineSchema.safeParse(record);
  if (!parsed.success) throw new StaticMachineStoreError(400, "invalid_machine");
  return parsed.data;
};
