import assert from "node:assert/strict";
import test from "node:test";

import worker from "./worker.js";

function concurrentUploadEnvironment() {
  const rowsByHash = new Map();
  const objects = new Map();
  let hashLookups = 0;
  let releaseInitialLookups;
  const initialLookups = new Promise((resolve) => {
    releaseInitialLookups = resolve;
  });

  const DB = {
    prepare(query) {
      return {
        bind(...values) {
          return {
            async first() {
              if (query.includes("FROM uploads WHERE hash = ?1")) {
                hashLookups += 1;
                if (hashLookups <= 2) {
                  if (hashLookups === 2) releaseInitialLookups();
                  await initialLookups;
                }
                const row = rowsByHash.get(values[0]);
                return row ? { id: row.id, r2_key: row.r2_key } : null;
              }
              if (query.includes("COUNT(*) AS n")) return { n: 0 };
              if (query.includes("SUM(bytes)")) return { s: 0 };
              throw new Error(`unexpected query: ${query}`);
            },
            async run() {
              const [id, hash, ip, bytes, appVersion, r2Key, createdAt] = values;
              if (rowsByHash.has(hash)) throw new Error("UNIQUE constraint failed: uploads.hash");
              rowsByHash.set(hash, {
                id, hash, ip, bytes, app_version: appVersion, r2_key: r2Key, created_at: createdAt,
              });
              return { success: true };
            },
          };
        },
      };
    },
  };

  return {
    env: {
      AC_LOGS_TOKEN: "synthetic-token",
      DB,
      LOGS: {
        async put(key, body) {
          objects.set(key, Buffer.from(body));
        },
        async delete(key) {
          objects.delete(key);
        },
      },
    },
    objects,
    rowsByHash,
  };
}

async function raceDuplicateUploads(crossSecond) {
  const { env, objects, rowsByHash } = concurrentUploadEnvironment();
  const body = Buffer.from(JSON.stringify({ schemaVersion: "capture.v1", appVersion: "test" }));
  const makeRequest = () => new Request("https://logs.example.test/upload", {
    method: "POST",
    headers: {
      "Content-Length": String(body.length),
      "CF-Connecting-IP": "192.0.2.10",
      "X-AC-Token": env.AC_LOGS_TOKEN,
    },
    body,
  });
  const originalNow = Date.now;
  let nowCalls = 0;
  const baseTime = Date.UTC(2026, 10, 26, 0, 0, 0);
  Date.now = () => baseTime + (crossSecond ? 1000 * nowCalls++ : 0);
  try {
    const responses = await Promise.all([
      worker.fetch(makeRequest(), env),
      worker.fetch(makeRequest(), env),
    ]);
    const payloads = await Promise.all(responses.map((response) => response.json()));
    const rows = [...rowsByHash.values()];
    assert.equal(responses[0].status, 200);
    assert.equal(responses[1].status, 200);
    assert.equal(payloads[0].id, payloads[1].id);
    assert.equal(rows.length, 1);
    assert.equal(objects.size, 1);
    assert.equal(objects.has(rows[0].r2_key), true);
    assert.equal(payloads.filter((payload) => payload.duplicate === true).length, 1);
  } finally {
    Date.now = originalNow;
  }
}

test("same-byte concurrent retries in one second keep one object and one id", async () => {
  await raceDuplicateUploads(false);
});

test("same-byte concurrent retries across seconds remove the unregistered object", async () => {
  await raceDuplicateUploads(true);
});
