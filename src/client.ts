import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { hostname as osHostname } from "node:os";
import { HeartbeatReporter } from "./heartbeat.js";
import { BundlePoller, diffBundleKeys, diffRotatedSecrets } from "./poller.js";
import {
  IconfiglyError,
  type ConfigUpdatedEvent,
  type HeartbeatResponse,
  type IconfiglyOptions,
  type RuntimeBundle,
  type SecretRotatedEvent,
  type VersionVector,
} from "./types.js";

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_CLIENT_VERSION = "1.0.0";

export class IconfiglyClient extends EventEmitter {
  readonly #options: Required<
    Pick<
      IconfiglyOptions,
      | "apiUrl"
      | "token"
      | "project"
      | "service"
      | "environment"
      | "instanceId"
      | "hostname"
      | "clientVersion"
      | "deploymentVersion"
      | "resolveSecrets"
      | "pollIntervalMs"
      | "heartbeatIntervalMs"
      | "requestTimeoutMs"
      | "enableBackgroundPolling"
      | "registerSignalHandlers"
      | "fetchImpl"
    >
  >;
  readonly #poller: BundlePoller;
  readonly #heartbeat: HeartbeatReporter;

  #bundle: RuntimeBundle | null = null;
  #closed = false;
  #sigtermListener: (() => void) | null = null;
  #sigintListener: (() => void) | null = null;

  constructor(options: IconfiglyOptions) {
    super();
    validateOptions(options);

    const resolvedHostname = options.hostname?.trim() || osHostname();
    const resolvedInstanceId =
      options.instanceId?.trim() || `${resolvedHostname}-${randomUUID().slice(0, 8)}`;

    this.#options = {
      apiUrl: options.apiUrl.trim(),
      token: options.token.trim(),
      project: options.project.trim(),
      service: options.service.trim(),
      environment: options.environment.trim(),
      instanceId: resolvedInstanceId,
      hostname: resolvedHostname,
      clientVersion: options.clientVersion?.trim() || DEFAULT_CLIENT_VERSION,
      deploymentVersion: options.deploymentVersion?.trim() || "",
      resolveSecrets: options.resolveSecrets ?? false,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      enableBackgroundPolling: options.enableBackgroundPolling ?? true,
      registerSignalHandlers: options.registerSignalHandlers ?? true,
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
    };

    this.#poller = new BundlePoller({
      apiUrl: this.#options.apiUrl,
      token: this.#options.token,
      project: this.#options.project,
      service: this.#options.service,
      environment: this.#options.environment,
      resolveSecrets: this.#options.resolveSecrets,
      pollIntervalMs: this.#options.pollIntervalMs,
      requestTimeoutMs: this.#options.requestTimeoutMs,
      fetchImpl: this.#options.fetchImpl,
    });

    this.#heartbeat = new HeartbeatReporter({
      apiUrl: this.#options.apiUrl,
      token: this.#options.token,
      project: this.#options.project,
      service: this.#options.service,
      environment: this.#options.environment,
      instanceId: this.#options.instanceId,
      hostname: this.#options.hostname,
      clientVersion: this.#options.clientVersion,
      deploymentVersion: this.#options.deploymentVersion,
      heartbeatIntervalMs: this.#options.heartbeatIntervalMs,
      requestTimeoutMs: this.#options.requestTimeoutMs,
      fetchImpl: this.#options.fetchImpl,
    });
  }

  get instanceId(): string {
    return this.#options.instanceId;
  }

  async load(): Promise<RuntimeBundle> {
    if (this.#closed) {
      throw new IconfiglyError("Cannot load a closed IconfiglyClient");
    }

    const result = await this.#poller.fetchBundle();
    if (result.notModified) {
      throw new IconfiglyError("Unexpected 304 Not Modified during initial bundle load");
    }

    this.#bundle = result.bundle;

    if (this.#options.registerSignalHandlers) {
      this.#attachSignalHandlers();
    }

    if (this.#options.enableBackgroundPolling) {
      this.#startBackgroundLoops();
      void this.#sendInitialHeartbeat(result.bundle);
    }

    return result.bundle;
  }

  async refresh(): Promise<boolean> {
    if (this.#closed) {
      return false;
    }

    const result = await this.#poller.fetchBundle(this.#bundle?.etag);
    if (result.notModified) {
      return false;
    }

    this.#applyBundleUpdate(result.bundle);
    return true;
  }

  async sendHeartbeat(): Promise<HeartbeatResponse> {
    const bundle = this.#requireBundle();
    const resp = await this.#heartbeat.sendHeartbeat(bundle);
    await this.#handleHeartbeatResponse(resp, bundle);
    return resp;
  }

  get(key: string, defaultVal?: string): string {
    const bundle = this.#requireBundle();
    const raw = bundle.flat_env[key] ?? bundle.configs[key];
    if (raw === undefined) {
      if (defaultVal !== undefined) {
        return defaultVal;
      }
      throw new IconfiglyError(`Missing configuration key "${key}"`);
    }
    return raw;
  }

  getNumber(key: string, defaultVal?: number): number {
    const bundle = this.#requireBundle();
    const raw = bundle.flat_env[key] ?? bundle.configs[key];
    if (raw === undefined) {
      if (defaultVal !== undefined) {
        return defaultVal;
      }
      throw new IconfiglyError(`Missing numeric configuration key "${key}"`);
    }

    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      if (defaultVal !== undefined) {
        return defaultVal;
      }
      throw new IconfiglyError(`Configuration key "${key}" is not a finite number: "${raw}"`);
    }
    return parsed;
  }

  getBoolean(key: string, defaultVal?: boolean): boolean {
    const bundle = this.#requireBundle();
    const raw = bundle.flat_env[key] ?? bundle.configs[key];
    if (raw === undefined) {
      if (defaultVal !== undefined) {
        return defaultVal;
      }
      throw new IconfiglyError(`Missing boolean configuration key "${key}"`);
    }

    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") {
      return true;
    }
    if (normalized === "false" || normalized === "0") {
      return false;
    }
    if (defaultVal !== undefined) {
      return defaultVal;
    }
    throw new IconfiglyError(`Configuration key "${key}" is not a boolean: "${raw}"`);
  }

  getJSON<T = unknown>(key: string, defaultVal?: T): T {
    const bundle = this.#requireBundle();
    const raw = bundle.flat_env[key] ?? bundle.configs[key];
    if (raw === undefined) {
      if (defaultVal !== undefined) {
        return defaultVal;
      }
      throw new IconfiglyError(`Missing JSON configuration key "${key}"`);
    }

    try {
      return JSON.parse(raw) as T;
    } catch (err) {
      if (defaultVal !== undefined) {
        return defaultVal;
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new IconfiglyError(`Configuration key "${key}" contains invalid JSON: ${message}`);
    }
  }

  getResource(slug: string): Record<string, unknown> {
    const bundle = this.#requireBundle();
    const resource = bundle.resources[slug];
    if (!resource) {
      throw new IconfiglyError(`Resource "${slug}" is not bound in the active runtime bundle`);
    }
    return { ...resource };
  }

  getSecret(refKey: string): string {
    const bundle = this.#requireBundle();
    const secretVal = bundle.secrets[refKey];
    if (secretVal === undefined) {
      throw new IconfiglyError(`Secret "${refKey}" is not present in the active runtime bundle`);
    }
    return secretVal;
  }

  getETag(): string | null {
    return this.#bundle?.etag ?? null;
  }

  getVersionVector(): VersionVector | null {
    if (!this.#bundle) {
      return null;
    }
    return {
      config_version: this.#bundle.version_vector.config_version,
      resource_versions: { ...this.#bundle.version_vector.resource_versions },
      secret_versions: { ...this.#bundle.version_vector.secret_versions },
    };
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;

    this.#poller.stop();
    this.#heartbeat.stop();
    this.#detachSignalHandlers();

    if (!this.#bundle) {
      return;
    }

    try {
      await this.#heartbeat.deregister();
    } catch (err) {
      this.#emitSafeError(err instanceof Error ? err : new IconfiglyError(String(err)));
    }
  }

  #requireBundle(): RuntimeBundle {
    if (!this.#bundle) {
      throw new IconfiglyError("IconfiglyClient has not been loaded; call await client.load() first");
    }
    return this.#bundle;
  }

  #startBackgroundLoops(): void {
    this.#poller.start(
      () => this.#bundle?.etag,
      (nextBundle) => {
        this.#applyBundleUpdate(nextBundle);
      },
      (err) => {
        this.#emitSafeError(err);
      },
    );

    this.#heartbeat.start(
      () => this.#bundle,
      async (resp, activeBundle) => {
        await this.#handleHeartbeatResponse(resp, activeBundle);
      },
      (err) => {
        this.#emitSafeError(err);
      },
    );
  }

  async #sendInitialHeartbeat(bundle: RuntimeBundle): Promise<void> {
    try {
      const resp = await this.#heartbeat.sendHeartbeat(bundle);
      await this.#handleHeartbeatResponse(resp, bundle);
    } catch (err) {
      if (!this.#closed) {
        this.#emitSafeError(err instanceof Error ? err : new IconfiglyError(String(err)));
      }
    }
  }

  async #handleHeartbeatResponse(resp: HeartbeatResponse, bundle: RuntimeBundle): Promise<void> {
    if (this.#closed) {
      return;
    }

    if (resp.drift_status === "DRIFTED") {
      this.emit("driftDetected", resp);
    }

    const etagMismatch = Boolean(resp.latest_etag && resp.latest_etag !== bundle.etag);
    if (resp.reload_required || etagMismatch) {
      await this.refresh();
    }
  }

  #applyBundleUpdate(nextBundle: RuntimeBundle): void {
    const previous = this.#bundle;
    if (previous && previous.etag === nextBundle.etag) {
      return;
    }

    const changedKeys = diffBundleKeys(previous, nextBundle);
    const rotatedKeys = diffRotatedSecrets(previous, nextBundle);
    const previousETag = previous?.etag ?? null;
    const previousSecretVersions = previous?.version_vector.secret_versions ?? {};

    this.#bundle = nextBundle;

    const updatedEvent: ConfigUpdatedEvent = {
      bundle: nextBundle,
      changedKeys,
      previousETag,
    };
    this.emit("configUpdated", updatedEvent);

    if (rotatedKeys.length > 0) {
      const rotatedEvent: SecretRotatedEvent = {
        bundle: nextBundle,
        rotatedKeys,
        previousSecretVersions: { ...previousSecretVersions },
      };
      this.emit("secretRotated", rotatedEvent);
    }
  }

  #attachSignalHandlers(): void {
    if (this.#sigtermListener || this.#sigintListener) {
      return;
    }

    this.#sigtermListener = () => {
      void this.close();
    };
    this.#sigintListener = () => {
      void this.close();
    };

    process.once("SIGTERM", this.#sigtermListener);
    process.once("SIGINT", this.#sigintListener);
  }

  #detachSignalHandlers(): void {
    if (this.#sigtermListener) {
      process.off("SIGTERM", this.#sigtermListener);
      this.#sigtermListener = null;
    }
    if (this.#sigintListener) {
      process.off("SIGINT", this.#sigintListener);
      this.#sigintListener = null;
    }
  }

  #emitSafeError(err: Error): void {
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
  }
}

function validateOptions(options: IconfiglyOptions): void {
  if (!options || typeof options !== "object") {
    throw new IconfiglyError("IconfiglyOptions object is required");
  }
  if (!options.apiUrl?.trim()) {
    throw new IconfiglyError("options.apiUrl is required");
  }
  if (!options.token?.trim()) {
    throw new IconfiglyError("options.token is required");
  }
  if (!options.project?.trim()) {
    throw new IconfiglyError("options.project is required");
  }
  if (!options.service?.trim()) {
    throw new IconfiglyError("options.service is required");
  }
  if (!options.environment?.trim()) {
    throw new IconfiglyError("options.environment is required");
  }
}
