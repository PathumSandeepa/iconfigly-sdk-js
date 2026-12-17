import { computeJitteredDelay } from "./poller.js";
import {
  createRequestSignal,
  IconfiglyError,
  parseErrorResponse,
  type DeregisterPayload,
  type HeartbeatPayload,
  type HeartbeatResponse,
  type RuntimeBundle,
} from "./types.js";

export interface HeartbeatReporterConfig {
  readonly apiUrl: string;
  readonly token: string;
  readonly project: string;
  readonly service: string;
  readonly environment: string;
  readonly instanceId: string;
  readonly hostname: string;
  readonly clientVersion: string;
  readonly deploymentVersion: string;
  readonly heartbeatIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly fetchImpl: typeof fetch;
}

export class HeartbeatReporter {
  readonly #config: HeartbeatReporterConfig;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #abortController: AbortController | null = null;
  #stopped = false;

  constructor(config: HeartbeatReporterConfig) {
    this.#config = config;
  }

  async sendHeartbeat(bundle: RuntimeBundle): Promise<HeartbeatResponse> {
    const base = this.#config.apiUrl.replace(/\/+$/, "");
    const payload: HeartbeatPayload = {
      project: this.#config.project,
      service: this.#config.service,
      environment: this.#config.environment,
      instance_id: this.#config.instanceId,
      hostname: this.#config.hostname,
      client_type: "SDK_JS",
      client_version: this.#config.clientVersion,
      deployment_version: this.#config.deploymentVersion,
      active_config_version: bundle.version_vector.config_version,
      active_resource_versions: bundle.version_vector.resource_versions ?? {},
      active_secret_versions: bundle.version_vector.secret_versions ?? {},
      bundle_checksum: bundle.etag,
    };

    const { signal, cleanup } = createRequestSignal(
      this.#abortController?.signal,
      this.#config.requestTimeoutMs,
    );

    try {
      const res = await this.#config.fetchImpl(`${base}/api/v1/telemetry/heartbeat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#config.token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        throw await parseErrorResponse(res);
      }

      const body = (await res.json()) as { data?: HeartbeatResponse } | HeartbeatResponse;
      const parsed = "data" in body && body.data ? body.data : (body as HeartbeatResponse);
      if (!parsed || typeof parsed.drift_status !== "string") {
        throw new IconfiglyError("Invalid heartbeat response returned by API", res.status);
      }

      return parsed;
    } finally {
      cleanup();
    }
  }

  async deregister(): Promise<void> {
    const base = this.#config.apiUrl.replace(/\/+$/, "");
    const payload: DeregisterPayload = {
      project: this.#config.project,
      service: this.#config.service,
      environment: this.#config.environment,
      instance_id: this.#config.instanceId,
    };

    const { signal, cleanup } = createRequestSignal(undefined, this.#config.requestTimeoutMs);
    try {
      const res = await this.#config.fetchImpl(`${base}/api/v1/telemetry/deregister`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#config.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok && res.status !== 204) {
        throw await parseErrorResponse(res);
      }
    } finally {
      cleanup();
    }
  }

  start(
    getBundle: () => RuntimeBundle | null,
    onResponse: (resp: HeartbeatResponse, bundle: RuntimeBundle) => Promise<void> | void,
    onError: (err: Error) => void,
  ): void {
    this.stop();
    this.#stopped = false;
    this.#abortController = new AbortController();

    const scheduleNext = (): void => {
      if (this.#stopped) {
        return;
      }
      const delay = computeJitteredDelay(this.#config.heartbeatIntervalMs);
      this.#timer = setTimeout(() => {
        void tick();
      }, delay);
      this.#timer.unref?.();
    };

    const tick = async (): Promise<void> => {
      if (this.#stopped) {
        return;
      }
      try {
        const bundle = getBundle();
        if (bundle) {
          const resp = await this.sendHeartbeat(bundle);
          if (!this.#stopped) {
            await onResponse(resp, bundle);
          }
        }
      } catch (err) {
        if (!this.#stopped) {
          onError(err instanceof Error ? err : new IconfiglyError(String(err)));
        }
      } finally {
        scheduleNext();
      }
    };

    scheduleNext();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#abortController !== null) {
      this.#abortController.abort();
      this.#abortController = null;
    }
  }
}
