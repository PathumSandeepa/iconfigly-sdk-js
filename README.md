# @iconfigly/sdk (`iconfigly-sdk-js`)

Zero-dependency Node.js and TypeScript SDK for **iconfigly** — load atomic runtime configuration bundles, poll for approved updates with conditional HTTP `ETag` (`304 Not Modified`), emit typed reload/rotation events, and report jittered instance heartbeats with graceful shutdown deregistration.

---

## Features

- **Zero Runtime Dependencies**: Built exclusively on native Node.js (`>=20`) APIs (`fetch`, `EventEmitter`, `node:crypto`, `node:os`, `AbortController`).
- **Dual ESM & CJS Builds**: Ships clean TypeScript declarations alongside both `dist/esm` and `dist/cjs` outputs.
- **Conditional ETag Polling**: Sends `If-None-Match` on background polls so unchanged bundles return `304 Not Modified` without re-fetching secrets.
- **Private Secret Storage**: Keeps the active `RuntimeBundle` inside a private `#bundle` class field to prevent accidental `console.log(client)` secret dumps.
- **Jittered Heartbeats & Clean Shutdown**: Reports `POST /api/v1/telemetry/heartbeat` with `.unref()` timers, triggers refreshes when `reload_required` or `latest_etag` changes, and attaches `SIGTERM`/`SIGINT` handlers to call `POST /api/v1/telemetry/deregister`.

---

## Requirements

- **Node.js**: `>= 20` (tested on Node.js 26 in CI)
- **TypeScript** (optional, for consumers): `>= 5.x`

---

## Quick Start

```ts
import { IconfiglyClient } from "@iconfigly/sdk";

const client = new IconfiglyClient({
  apiUrl: process.env.ICONFIGLY_API_URL ?? "http://localhost:8080",
  token: process.env.ICONFIGLY_TOKEN!,
  project: "core-banking",
  service: "payment-service",
  environment: "uat",
  resolveSecrets: true,
  deploymentVersion: "2.8.4",
});

client.on("configUpdated", ({ changedKeys, previousETag }) => {
  console.log("Config updated:", changedKeys, "from", previousETag);
});

client.on("secretRotated", ({ rotatedKeys }) => {
  console.log("Secrets rotated:", rotatedKeys);
});

client.on("driftDetected", (resp) => {
  console.warn("Drift detected:", resp.drift_reasons);
});

client.on("error", (err) => {
  console.error("iconfigly SDK error:", err);
});

await client.load();

// O(1) synchronous reads from the active in-memory snapshot
const logLevel = client.get("LOG_LEVEL", "info");
const retryCount = client.getNumber("PAYMENT_RETRY_COUNT", 3);
const featureOn = client.getBoolean("ENABLE_INSTANT_REFUNDS", false);
const flags = client.getJSON<Record<string, boolean>>("FEATURE_FLAGS", {});
const dbMeta = client.getResource("payments-db");
const dbPassword = client.getSecret("DB_PASSWORD");

// Gracefully stop background loops and deregister instance
await client.close();
```

---

## API Overview

### `IconfiglyOptions`

| Option | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `apiUrl` | Yes | — | iconfigly API base URL |
| `token` | Yes | — | Personal Access Token (`icfg_pat_...`) |
| `project` | Yes | — | Project slug |
| `service` | Yes | — | Service slug |
| `environment` | Yes | — | Environment slug (`dev`, `qa`, `uat`, `prod`) |
| `instanceId` | No | `<hostname>-<uuid8>` | Unique instance identifier |
| `hostname` | No | `os.hostname()` | Reported instance hostname |
| `clientVersion` | No | `1.0.0` | Reported SDK version |
| `deploymentVersion` | No | `""` | Application version / Git SHA |
| `resolveSecrets` | No | `false` | Resolve attached KV v2 secrets from OpenBao |
| `pollIntervalMs` | No | `30000` | Bundle poll interval in ms (±15% jitter) |
| `heartbeatIntervalMs` | No | `30000` | Heartbeat interval in ms (±15% jitter) |
| `requestTimeoutMs` | No | `5000` | Per-request timeout in ms |
| `enableBackgroundPolling` | No | `true` | Start background ETag poller & heartbeat reporter |
| `registerSignalHandlers` | No | `true` | Auto-close on `SIGTERM` and `SIGINT` |
| `fetchImpl` | No | `globalThis.fetch` | Custom `fetch` implementation (useful in tests) |

### Key Methods

- `load(): Promise<RuntimeBundle>` — Fetches the initial bundle, attaches signal handlers, and starts background loops.
- `refresh(): Promise<boolean>` — Performs a conditional `If-None-Match` fetch; returns `true` if updated.
- `sendHeartbeat(): Promise<HeartbeatResponse>` — Sends an immediate heartbeat and refreshes if drifted.
- `get(key, defaultVal?)`, `getNumber(key, defaultVal?)`, `getBoolean(key, defaultVal?)`, `getJSON<T>(key, defaultVal?)` — Typed reads from `flat_env` / `configs`.
- `getResource(slug)` — Returns a shallow copy of bound resource metadata.
- `getSecret(refKey)` — Reads a resolved secret from the active bundle.
- `getETag()`, `getVersionVector()` — Inspects current snapshot metadata.
- `close(): Promise<void>` — Stops timers, detaches signal handlers, and deregisters the instance.

### Events

- `configUpdated` — `{ bundle, changedKeys, previousETag }`
- `secretRotated` — `{ bundle, rotatedKeys, previousSecretVersions }`
- `driftDetected` — `HeartbeatResponse`
- `error` — `Error` (only emitted when an `error` listener is attached)

---

## Development & Testing

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Or run inside Docker from `iconfigly-infra`:

```bash
docker compose --profile tools run --rm sdk-test
```

---

## Repository Structure

```text
src/
├── index.ts                 # Public exports
├── types.ts                 # Types, errors, AbortSignal & RFC 9457 helpers
├── client.ts                # IconfiglyClient with private #bundle snapshot
├── poller.ts                # Jittered ETag poller and bundle diff utilities
└── heartbeat.ts             # Heartbeat reporter and deregister client
test/client.test.ts          # node:test contract tests
.github/workflows/release.yml
```

---

## License

MIT License.
