<div align="center">

# @iconfigly/sdk (`iconfigly-sdk-js`)

**Zero-dependency Node.js & TypeScript SDK for iconfigly runtime bundles, ETag polling, and fleet telemetry.**

[![Release](https://img.shields.io/badge/release-v1.0.2-A7F175?style=flat-square&labelColor=0e1318)](https://github.com/PathumSandeepa/iconfigly-sdk-js/releases)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-5FA04E?style=flat-square&logo=node.js&logoColor=white&labelColor=0e1318)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white&labelColor=0e1318)](https://www.typescriptlang.org/)
[![Dependencies](https://img.shields.io/badge/runtime_deps-0-A7F175?style=flat-square&labelColor=0e1318)](#what-it-does)
[![License: MIT](https://img.shields.io/badge/license-MIT-white?style=flat-square&labelColor=0e1318)](https://opensource.org/licenses/MIT)

[Live Docs](https://pathumsandeepa.github.io/iconfigly-docs/docs#polyglot-sdks) | [Backend API](https://github.com/PathumSandeepa/iconfigly-api) | [Releases](https://github.com/PathumSandeepa/iconfigly-sdk-js/releases)

</div>

---

## What It Does

`@iconfigly/sdk` connects Node.js and TypeScript services directly to **iconfigly** so your application always knows which config values, bound resource metadata, and secret versions it is running with.

- **Loads one atomic snapshot at startup**: `await client.load()` fetches the complete runtime bundle from `GET /api/v1/runtime/bundle` before your app handles requests.
- **Reads values synchronously in memory**: `get()`, `getNumber()`, `getBoolean()`, `getJSON()`, `getResource()`, and `getSecret()` read directly from the in-memory bundle without hitting the network.
- **Polls efficiently with `ETag`**: Sends `If-None-Match` on background polls so unchanged bundles return `304 Not Modified` without re-resolving secrets in OpenBao.
- **Keeps secrets off object dumps**: Stores the active bundle inside an ES private `#bundle` field so logging the client object will not print secret values.
- **Notifies your app when values change**: Extends `EventEmitter` to emit `configUpdated`, `secretRotated`, `driftDetected`, and `error` events.
- **Reports heartbeats and shuts down cleanly**: Sends periodic heartbeats with +/-15% jitter on `.unref()` timers, refreshes automatically when the API signals drift, and attaches `SIGTERM`/`SIGINT` hooks to deregister the instance on exit.
- **Zero runtime dependencies**: Uses only native Node.js (`>=20`) APIs and ships both ESM and CJS builds with TypeScript declarations.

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

// Synchronous in-memory reads from active snapshot
const logLevel = client.get("LOG_LEVEL", "info");
const retries = client.getNumber("PAYMENT_RETRY_COUNT", 3);
const instantRefunds = client.getBoolean("ENABLE_INSTANT_REFUNDS", false);
const flags = client.getJSON<Record<string, boolean>>("FEATURE_FLAGS", {});
const dbMeta = client.getResource("payments-db");
const dbPassword = client.getSecret("DB_PASSWORD");

// Clean shutdown & instance deregistration
await client.close();
```

---

## Configuration Options (`IconfiglyOptions`)

| Option | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `apiUrl` | **Yes** | (none) | iconfigly API base URL |
| `token` | **Yes** | (none) | Personal Access Token (`icfg_pat_...`) |
| `project` | **Yes** | (none) | Project slug |
| `service` | **Yes** | (none) | Service slug |
| `environment` | **Yes** | (none) | Environment slug (`dev`, `qa`, `uat`, `prod`) |
| `instanceId` | No | `<hostname>-<uuid8>` | Unique instance identifier |
| `hostname` | No | `os.hostname()` | Reported instance hostname |
| `clientVersion` | No | `1.0.0` | Reported SDK version |
| `deploymentVersion` | No | `""` | Application version / Git SHA |
| `resolveSecrets` | No | `false` | Resolve OpenBao KV v2 secrets in bundle |
| `pollIntervalMs` | No | `30000` | Bundle poll interval (ms, +/-15% jitter) |
| `heartbeatIntervalMs` | No | `30000` | Heartbeat interval (ms, +/-15% jitter) |
| `requestTimeoutMs` | No | `5000` | Per-request timeout (ms) |
| `enableBackgroundPolling` | No | `true` | Start background ETag & heartbeat loops |
| `registerSignalHandlers` | No | `true` | Auto-close on `SIGTERM` / `SIGINT` |
| `fetchImpl` | No | `globalThis.fetch` | Injectable `fetch` for tests |

---

## Testing & Build

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Via Docker Compose (from `iconfigly-infra`):

```bash
docker compose --profile tools run --rm sdk-test
```

---

## Repository Structure

```text
src/
├── index.ts                  # Public exports
├── types.ts                  # Interfaces, errors & RFC 9457 helpers
├── client.ts                 # IconfiglyClient (private #bundle, events, typed getters)
├── poller.ts                 # Jittered ETag poller & key diff helpers
└── heartbeat.ts              # Heartbeat reporter & deregister client
test/client.test.ts           # node:test contract suite
.github/workflows/release.yml # CI check & GitHub Release workflow
```

---

## Ecosystem

| Repository | Role |
| :--- | :--- |
| [**iconfigly-sdk-js**](https://github.com/PathumSandeepa/iconfigly-sdk-js) | Zero-dependency Node.js / TypeScript SDK (this repo) |
| [iconfigly-sdk-go](https://github.com/PathumSandeepa/iconfigly-sdk-go) | Zero-dependency Go SDK (`atomic.Pointer` snapshots) |
| [iconfigly-sdk-ja](https://github.com/PathumSandeepa/iconfigly-sdk-ja) | Java 21 client & Spring Boot 3.4 Starter SDK |
| [iconfigly-cli](https://github.com/PathumSandeepa/iconfigly-cli) | Cross-platform Go CLI (`iconfigly run` zero-disk injection) |
| [iconfigly-api](https://github.com/PathumSandeepa/iconfigly-api) | Go 1.27 modular monolith control-plane API |
| [iconfigly-web](https://github.com/PathumSandeepa/iconfigly-web) | Next.js 16 web console |
| [iconfigly-infra](https://github.com/PathumSandeepa/iconfigly-infra) | Docker Compose stack & tool runners |
| [iconfigly-docs](https://github.com/PathumSandeepa/iconfigly-docs) | Marketing site, docs & engineering blueprints |
| [iconfigly-operator](https://github.com/PathumSandeepa/iconfigly-operator) | Kubernetes Operator for `ServiceConfigBinding` CRDs |

---

## License

MIT License.
