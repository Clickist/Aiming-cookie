
const MAX_BODY = 10 * 1024 * 1024;
const RATE_LIMIT_PER_HOUR = 10;
const DAILY_BYTE_CAP = 200 * 1024 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-AC-Token",
  "Access-Control-Max-Age": "86400",
};

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function beijingParts(nowMs) {
  const shifted = new Date(nowMs + 8 * 3600e3).toISOString();
  const day = shifted.slice(0, 10).replaceAll("-", "");
  const time = shifted.slice(11, 19).replaceAll(":", "");
  const dayStartMs = Math.floor((nowMs + 8 * 3600e3) / 86400e3) * 86400e3 - 8 * 3600e3;
  return { day, time, dayStartMs };
}

function reply(payload, status = 200, extra = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...CORS, "Content-Length": "0" } });
    }
    if (url.pathname === "/healthz" && req.method === "GET") {
      return new Response("ok", { headers: { ...CORS, "Content-Type": "text/plain" } });
    }
    if (url.pathname !== "/upload" || req.method !== "POST") {
      return reply({ error: "not found" }, 404);
    }
    if (!env.AC_LOGS_TOKEN || req.headers.get("X-AC-Token") !== env.AC_LOGS_TOKEN) {
      return reply({ error: "forbidden" }, 403);
    }

    const declared = Number(req.headers.get("Content-Length") || "0");
    if (!(declared > 0) || declared > MAX_BODY) {
      return reply({ error: "invalid or oversized body" }, 413);
    }
    const body = await req.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > MAX_BODY) {
      return reply({ error: "invalid or oversized body" }, 413);
    }

    let appVersion = "unknown";
    try {
      const bundle = JSON.parse(new TextDecoder().decode(body));
      if (!bundle || typeof bundle !== "object" || !("schemaVersion" in bundle)) throw new Error("bad");
      appVersion = String(bundle.appVersion ?? bundle.app_version ?? "unknown");
    } catch {
      return reply({ error: "body must be a capture diagnostics bundle JSON" }, 400);
    }

    const hash = await sha256Hex(body);
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    const now = Date.now();
    const { day, time, dayStartMs } = beijingParts(now);

    const dup = await env.DB.prepare("SELECT id FROM uploads WHERE hash = ?1").bind(hash).first();
    if (dup) {
      return reply({ id: dup.id, duplicate: true });
    }

    const recent = await env.DB
      .prepare("SELECT COUNT(*) AS n FROM uploads WHERE ip = ?1 AND created_at > ?2")
      .bind(ip, now - 3600e3)
      .first();
    if ((recent?.n ?? 0) >= RATE_LIMIT_PER_HOUR) {
      return reply({ error: "rate limited", retry_after: 600 }, 429, { "Retry-After": "600" });
    }

    const today = await env.DB
      .prepare("SELECT COALESCE(SUM(bytes), 0) AS s FROM uploads WHERE created_at > ?1")
      .bind(dayStartMs)
      .first();
    if ((today?.s ?? 0) + body.byteLength > DAILY_BYTE_CAP) {
      return reply({ error: "daily quota exceeded, try tomorrow" }, 503);
    }

    const id = `${day}-${time}-${hash.slice(0, 8)}`;
    const r2Key = `bundles/${day}/${id}.json`;
    await env.LOGS.put(r2Key, body);
    try {
      await env.DB
        .prepare(
          "INSERT INTO uploads (id, hash, ip, bytes, app_version, r2_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
        )
        .bind(id, hash, ip, body.byteLength, appVersion, r2Key, now)
        .run();
    } catch (error) {
      const raced = await env.DB
        .prepare("SELECT id, r2_key FROM uploads WHERE hash = ?1")
        .bind(hash)
        .first();
      if (raced) {
        if (raced.r2_key !== r2Key) await env.LOGS.delete(r2Key);
        return reply({ id: raced.id, duplicate: true });
      }
      throw error;
    }

    console.log(`[upload] id=${id} bytes=${body.byteLength} app=${appVersion} ip=${ip}`);
    return reply({ id, bytes: body.byteLength });
  },
};
