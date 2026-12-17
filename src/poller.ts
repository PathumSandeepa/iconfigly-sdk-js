import {
  createRequestSignal,
  IconfiglyError,
  parseErrorResponse,
  type RuntimeBundle,
} from "./types.js";

const JITTER_FRACTION = 0.15;

export function computeJitteredDelay(baseMs: number, randomFn: () => number = Math.random): number {
  if (baseMs <= 0) {
    return 1;
  }
  const offset = (randomFn() * 2 - 1) * JITTER_FRACTION * baseMs;
  return Math.max(1, Math.round(baseMs + offset));
}

export function diffBundleKeys(prev: RuntimeBundle | null, next: RuntimeBundle): string[] {
  if (!prev) {
    return Object.keys(next.flat_env).sort();
  }

  const changed = new Set<string>();
  const allKeys = new Set<string>([
    ...Object.keys(prev.flat_env),
    ...Object.keys(next.flat_env),
  ]);

  for (const key of allKeys) {
    if (prev.flat_env[key] !== next.flat_env[key]) {
      changed.add(key);
    }
  }

  return Array.from(changed).sort();
}

export function diffRotatedSecrets(prev: RuntimeBundle | null, next: RuntimeBundle): string[] {
  if (!prev) {
    return [];
  }

  const rotated: string[] = [];
  const prevSecrets = prev.version_vector?.secret_versions ?? {};
  const nextSecrets = next.version_vector?.secret_versions ?? {};

  for (const [refKey, nextVersion] of Object.entries(nextSecrets)) {
    if (prevSecrets[refKey] !== nextVersion) {
      rotated.push(refKey);
    }
  }

  return rotated.sort();
}

export interface BundlePollerConfig {
  readonly apiUrl: string;
  readonly token: string;
  readonly project: string;
  readonly service: string;
  readonly environment: string;
  readonly resolveSecrets: boolean;
  readonly pollIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly fetchImpl: typeof fetch;
}

export type FetchBundleResult =
  | { readonly notModified: true; readonly bundle: null }
  | { readonly notModified: false; readonly bundle: RuntimeBundle };

export class BundlePoller {
  readonly #config: BundlePollerConfig;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #abortController: AbortController | null = null;
  #stopped = false;
  #inFlight: Promise<FetchBundleResult> | null = null;

  constructor(config: BundlePollerConfig) {
    this.#config = config;
  }

  async fetchBundle(currentETag?: string): Promise<FetchBundleResult> {
    if (this.#inFlight) {
      return this.#inFlight;
    }

    this.#inFlight = this.#executeFetch(currentETag);
    try {
      return await this.#inFlight;
    } finally {
      this.#inFlight = null;
    }
  }

  start(
    getCurrentETag: () => string | undefined,
    onBundle: (bundle: RuntimeBundle) => void,
    onError: (err: Error) => void,
  ): void {
    this.stop();
    this.#stopped = false;
    this.#abortController = new AbortController();

    const scheduleNext = (): void => {
      if (this.#stopped) {
        return;
      }
      const delay = computeJitteredDelay(this.#config.pollIntervalMs);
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
        const result = await this.fetchBundle(getCurrentETag());
        if (!this.#stopped && !result.notModified) {
          onBundle(result.bundle);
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

  async #executeFetch(currentETag?: string): Promise<FetchBundleResult> {
    const base = this.#config.apiUrl.replace(/\/+$/, "");
    const params = new URLSearchParams({
      project: this.#config.project,
      service: this.#config.service,
      env: this.#config.environment,
      resolve_secrets: this.#config.resolveSecrets ? "true" : "false",
    });

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#config.token}`,
      Accept: "application/json",
    };
    if (currentETag) {
      headers["If-None-Match"] = currentETag.startsWith('"') ? currentETag : `"${currentETag}"`;
    }

    const { signal, cleanup } = createRequestSignal(
      this.#abortController?.signal,
      this.#config.requestTimeoutMs,
    );

    try {
      const res = await this.#config.fetchImpl(`${base}/api/v1/runtime/bundle?${params.toString()}`, {
        method: "GET",
        headers,
        signal,
      });

      if (res.status === 304) {
        return { notModified: true, bundle: null };
      }

      if (!res.ok) {
        throw await parseErrorResponse(res);
      }

      const payload = (await res.json()) as { data?: RuntimeBundle } | RuntimeBundle;
      const bundle = "data" in payload && payload.data ? payload.data : (payload as RuntimeBundle);
      if (!bundle || typeof bundle.etag !== "string") {
        throw new IconfiglyError("Invalid runtime bundle payload returned by API", res.status);
      }

      return { notModified: false, bundle };
    } finally {
      cleanup();
    }
  }
}
