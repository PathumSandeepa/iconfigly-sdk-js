export type ClientType = "CLI" | "SDK_JS" | "SDK_GO" | "SDK_JAVA" | "K8S_OPERATOR";

export type DriftStatus = "IN_SYNC" | "DRIFTED" | "STALE" | "DEREGISTERED";

export type DriftDimension = "SERVICE_CONFIG" | "RESOURCE_METADATA" | "SECRET_REF";

export interface DriftReason {
  readonly dimension: DriftDimension;
  readonly key: string;
  readonly expected: number;
  readonly actual: number;
}

export interface VersionVector {
  readonly config_version: number;
  readonly resource_versions: Record<string, number>;
  readonly secret_versions: Record<string, number>;
}

export interface RuntimeBundle {
  readonly service_id: string;
  readonly environment_id: string;
  readonly project_slug: string;
  readonly service_slug: string;
  readonly environment_slug: string;
  readonly etag: string;
  readonly version_vector: VersionVector;
  readonly configs: Record<string, string>;
  readonly resources: Record<string, Record<string, unknown>>;
  readonly secrets: Record<string, string>;
  readonly flat_env: Record<string, string>;
  readonly generated_at: string;
}

export interface HeartbeatPayload {
  readonly project: string;
  readonly service: string;
  readonly environment: string;
  readonly instance_id: string;
  readonly hostname: string;
  readonly client_type: ClientType;
  readonly client_version: string;
  readonly deployment_version: string;
  readonly active_config_version: number;
  readonly active_resource_versions: Record<string, number>;
  readonly active_secret_versions: Record<string, number>;
  readonly bundle_checksum: string;
}

export interface HeartbeatResponse {
  readonly instance_id: string;
  readonly drift_status: DriftStatus;
  readonly drift_reasons: DriftReason[];
  readonly latest_etag: string;
  readonly reload_required: boolean;
}

export interface DeregisterPayload {
  readonly project: string;
  readonly service: string;
  readonly environment: string;
  readonly instance_id: string;
}

export interface IconfiglyOptions {
  readonly apiUrl: string;
  readonly token: string;
  readonly project: string;
  readonly service: string;
  readonly environment: string;
  readonly instanceId?: string;
  readonly hostname?: string;
  readonly clientVersion?: string;
  readonly deploymentVersion?: string;
  readonly resolveSecrets?: boolean;
  readonly pollIntervalMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly enableBackgroundPolling?: boolean;
  readonly registerSignalHandlers?: boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface ConfigUpdatedEvent {
  readonly bundle: RuntimeBundle;
  readonly changedKeys: string[];
  readonly previousETag: string | null;
}

export interface SecretRotatedEvent {
  readonly bundle: RuntimeBundle;
  readonly rotatedKeys: string[];
  readonly previousSecretVersions: Record<string, number>;
}

export class IconfiglyError extends Error {
  readonly statusCode?: number;
  readonly detail?: string;

  constructor(message: string, statusCode?: number, detail?: string) {
    super(message);
    this.name = "IconfiglyError";
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

export function createRequestSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort(new IconfiglyError(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timeoutHandle.unref?.();

  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timeoutHandle);
      controller.abort(parentSignal.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutHandle);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

export async function parseErrorResponse(res: Response): Promise<IconfiglyError> {
  try {
    const raw = await res.text();
    if (!raw) {
      return new IconfiglyError(`iconfigly API request failed with HTTP ${res.status}`, res.status);
    }
    const parsed = JSON.parse(raw) as { title?: string; detail?: string; message?: string };
    const detail = parsed.detail || parsed.message || parsed.title || raw;
    return new IconfiglyError(`iconfigly API error (${res.status}): ${detail}`, res.status, detail);
  } catch {
    return new IconfiglyError(`iconfigly API request failed with HTTP ${res.status}`, res.status);
  }
}
