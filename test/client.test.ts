import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, it } from "node:test";
import { inspect } from "node:util";
import {
  computeJitteredDelay,
  IconfiglyClient,
  IconfiglyError,
  type ConfigUpdatedEvent,
  type HeartbeatPayload,
  type HeartbeatResponse,
  type RuntimeBundle,
  type SecretRotatedEvent,
} from "../src/index.js";

function makeBundle(overrides: Partial<RuntimeBundle> = {}): RuntimeBundle {
  return {
    service_id: "0192e226-9f44-7f1b-a951-8728d48bb703",
    environment_id: "0192e226-9f44-7f1b-a951-8728d48bb704",
    project_slug: "core-banking",
    service_slug: "payment-service",
    environment_slug: "uat",
    etag: "sha256:etag-v1",
    version_vector: {
      config_version: 14,
      resource_versions: { "payments-db": 2 },
      secret_versions: { DB_PASSWORD: 1 },
    },
    configs: {
      LOG_LEVEL: "info",
      PAYMENT_RETRY_COUNT: "3",
      FEATURE_ASYNC_SETTLE: "true",
      LIMITS_JSON: '{"daily":5000,"currency":"USD"}',
    },
    resources: {
      "payments-db": {
        host: "postgres",
        port: 5432,
        database_name: "iconfigly",
      },
    },
    secrets: {
      DB_PASSWORD: "uat-secret-password-v1",
    },
    flat_env: {
      LOG_LEVEL: "info",
      PAYMENT_RETRY_COUNT: "3",
      FEATURE_ASYNC_SETTLE: "true",
      LIMITS_JSON: '{"daily":5000,"currency":"USD"}',
      PAYMENTS_DB_HOST: "postgres",
      PAYMENTS_DB_PORT: "5432",
      PAYMENTS_DB_DATABASE_NAME: "iconfigly",
      DB_PASSWORD: "uat-secret-password-v1",
    },
    generated_at: "2026-12-17T00:00:00Z",
    ...overrides,
  };
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...headers,
  });
  res.end(body);
}

describe("computeJitteredDelay", () => {
  it("applies +/-15% uniform jitter around base interval", () => {
    assert.equal(computeJitteredDelay(10_000, () => 0), 8_500);
    assert.equal(computeJitteredDelay(10_000, () => 0.5), 10_000);
    assert.equal(computeJitteredDelay(10_000, () => 1), 11_500);
    assert.equal(computeJitteredDelay(0, () => 0), 1);
  });
});

describe("IconfiglyClient", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it("loads bundle, enforces typed getters, and hides secrets from object inspection", async () => {
    let activeBundle = makeBundle();
    const seenIfNoneMatch: Array<string | undefined> = [];
    const deregisteredPayloads: Array<Record<string, unknown>> = [];

    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer icfg_pat_test") {
        sendJson(res, 401, { title: "Unauthorized", detail: "invalid token" });
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/v1/runtime/bundle") {
        assert.equal(url.searchParams.get("project"), "core-banking");
        assert.equal(url.searchParams.get("service"), "payment-service");
        assert.equal(url.searchParams.get("env"), "uat");
        assert.equal(url.searchParams.get("resolve_secrets"), "true");

        const inm = req.headers["if-none-match"];
        seenIfNoneMatch.push(typeof inm === "string" ? inm : undefined);
        if (typeof inm === "string" && inm.replace(/^"|"$/g, "") === activeBundle.etag) {
          res.writeHead(304, { ETag: `"${activeBundle.etag}"` });
          res.end();
          return;
        }

        sendJson(res, 200, { data: activeBundle }, { ETag: `"${activeBundle.etag}"` });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/v1/telemetry/deregister") {
        deregisteredPayloads.push(await readJsonBody(req));
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));

    const client = new IconfiglyClient({
      apiUrl: baseUrl,
      token: "icfg_pat_test",
      project: "core-banking",
      service: "payment-service",
      environment: "uat",
      instanceId: "pod-pay-01",
      resolveSecrets: true,
      enableBackgroundPolling: false,
      registerSignalHandlers: false,
    });
    cleanups.push(() => client.close());

    const loaded = await client.load();
    assert.equal(loaded.etag, "sha256:etag-v1");
    assert.equal(client.getETag(), "sha256:etag-v1");
    assert.equal(client.get("LOG_LEVEL"), "info");
    assert.equal(client.get("MISSING_KEY", "fallback"), "fallback");
    assert.equal(client.getNumber("PAYMENT_RETRY_COUNT"), 3);
    assert.equal(client.getNumber("MISSING_NUM", 99), 99);
    assert.equal(client.getBoolean("FEATURE_ASYNC_SETTLE"), true);
    assert.equal(client.getBoolean("MISSING_BOOL", false), false);
    assert.deepEqual(client.getJSON<{ daily: number; currency: string }>("LIMITS_JSON"), {
      daily: 5000,
      currency: "USD",
    });
    assert.deepEqual(client.getResource("payments-db"), {
      host: "postgres",
      port: 5432,
      database_name: "iconfigly",
    });
    assert.equal(client.getSecret("DB_PASSWORD"), "uat-secret-password-v1");

    assert.throws(() => client.get("UNKNOWN_KEY"), IconfiglyError);

    const inspected = inspect(client);
    const serialized = JSON.stringify(client);
    assert.equal(inspected.includes("uat-secret-password-v1"), false);
    assert.equal(serialized.includes("uat-secret-password-v1"), false);

    const updatedEvents: ConfigUpdatedEvent[] = [];
    client.on("configUpdated", (ev: ConfigUpdatedEvent) => updatedEvents.push(ev));

    const refreshedOn304 = await client.refresh();
    assert.equal(refreshedOn304, false);
    assert.equal(seenIfNoneMatch[1], '"sha256:etag-v1"');
    assert.equal(updatedEvents.length, 0);

    await client.close();
    await client.close();
    assert.equal(deregisteredPayloads.length, 1);
    assert.deepEqual(deregisteredPayloads[0], {
      project: "core-banking",
      service: "payment-service",
      environment: "uat",
      instance_id: "pod-pay-01",
    });
  });

  it("hot-reloads bundle on heartbeat reload_required=true and emits events", async () => {
    let activeBundle = makeBundle();
    let heartbeatCalls = 0;
    const receivedHeartbeats: HeartbeatPayload[] = [];

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/v1/runtime/bundle") {
        sendJson(res, 200, { data: activeBundle }, { ETag: `"${activeBundle.etag}"` });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/v1/telemetry/heartbeat") {
        heartbeatCalls++;
        const payload = (await readJsonBody(req)) as unknown as HeartbeatPayload;
        receivedHeartbeats.push(payload);

        if (heartbeatCalls === 1) {
          const resp: HeartbeatResponse = {
            instance_id: payload.instance_id,
            drift_status: "DRIFTED",
            drift_reasons: [
              { dimension: "SERVICE_CONFIG", key: "config_version", expected: 15, actual: 14 },
              { dimension: "SECRET_REF", key: "DB_PASSWORD", expected: 2, actual: 1 },
            ],
            latest_etag: "sha256:etag-v2",
            reload_required: true,
          };
          sendJson(res, 200, { data: resp });
          return;
        }

        const okResp: HeartbeatResponse = {
          instance_id: payload.instance_id,
          drift_status: "IN_SYNC",
          drift_reasons: [],
          latest_etag: "sha256:etag-v2",
          reload_required: false,
        };
        sendJson(res, 200, { data: okResp });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/v1/telemetry/deregister") {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));

    const client = new IconfiglyClient({
      apiUrl: baseUrl,
      token: "icfg_pat_test",
      project: "core-banking",
      service: "payment-service",
      environment: "uat",
      instanceId: "pod-pay-02",
      deploymentVersion: "2.8.4",
      resolveSecrets: true,
      enableBackgroundPolling: false,
      registerSignalHandlers: false,
    });
    cleanups.push(() => client.close());

    await client.load();

    const driftEvents: HeartbeatResponse[] = [];
    const updatedEvents: ConfigUpdatedEvent[] = [];
    const rotatedEvents: SecretRotatedEvent[] = [];
    client.on("driftDetected", (ev: HeartbeatResponse) => driftEvents.push(ev));
    client.on("configUpdated", (ev: ConfigUpdatedEvent) => updatedEvents.push(ev));
    client.on("secretRotated", (ev: SecretRotatedEvent) => rotatedEvents.push(ev));

    activeBundle = makeBundle({
      etag: "sha256:etag-v2",
      version_vector: {
        config_version: 15,
        resource_versions: { "payments-db": 2 },
        secret_versions: { DB_PASSWORD: 2 },
      },
      configs: {
        LOG_LEVEL: "debug",
        PAYMENT_RETRY_COUNT: "5",
        FEATURE_ASYNC_SETTLE: "true",
        LIMITS_JSON: '{"daily":5000,"currency":"USD"}',
      },
      secrets: {
        DB_PASSWORD: "uat-secret-password-v2",
      },
      flat_env: {
        LOG_LEVEL: "debug",
        PAYMENT_RETRY_COUNT: "5",
        FEATURE_ASYNC_SETTLE: "true",
        LIMITS_JSON: '{"daily":5000,"currency":"USD"}',
        PAYMENTS_DB_HOST: "postgres",
        PAYMENTS_DB_PORT: "5432",
        PAYMENTS_DB_DATABASE_NAME: "iconfigly",
        DB_PASSWORD: "uat-secret-password-v2",
      },
    });

    const firstHeartbeat = await client.sendHeartbeat();
    assert.equal(firstHeartbeat.drift_status, "DRIFTED");
    assert.equal(receivedHeartbeats[0]?.client_type, "SDK_JS");
    assert.equal(receivedHeartbeats[0]?.deployment_version, "2.8.4");
    assert.equal(driftEvents.length, 1);
    assert.equal(updatedEvents.length, 1);
    assert.deepEqual(updatedEvents[0]?.changedKeys, ["DB_PASSWORD", "LOG_LEVEL", "PAYMENT_RETRY_COUNT"]);
    assert.equal(rotatedEvents.length, 1);
    assert.deepEqual(rotatedEvents[0]?.rotatedKeys, ["DB_PASSWORD"]);

    assert.equal(client.getNumber("PAYMENT_RETRY_COUNT"), 5);
    assert.equal(client.getSecret("DB_PASSWORD"), "uat-secret-password-v2");
    assert.equal(client.getETag(), "sha256:etag-v2");

    const secondHeartbeat = await client.sendHeartbeat();
    assert.equal(secondHeartbeat.drift_status, "IN_SYNC");
    assert.equal(receivedHeartbeats[1]?.active_config_version, 15);
    assert.equal(receivedHeartbeats[1]?.active_secret_versions.DB_PASSWORD, 2);
  });

  it("fails fast on unauthorized initial load", async () => {
    const server = createServer((_req, res) => {
      sendJson(res, 401, { title: "Unauthorized", detail: "invalid personal access token" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));

    const client = new IconfiglyClient({
      apiUrl: baseUrl,
      token: "bad-token",
      project: "core-banking",
      service: "payment-service",
      environment: "uat",
      enableBackgroundPolling: false,
      registerSignalHandlers: false,
    });

    await assert.rejects(
      () => client.load(),
      (err: unknown) => err instanceof IconfiglyError && err.statusCode === 401,
    );
  });
});
