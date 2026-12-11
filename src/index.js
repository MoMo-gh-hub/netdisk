import { Redis } from "@upstash/redis";
import PAGE from "./page.html";

const PREFIX = "netdisk:";
const MAX_SIZE = 25 * 1024 * 1024;
const STORAGE_TOTAL = 1024 * 1024 * 1024; // 1 GB

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function getRedis(env) {
  return new Redis({ url: env.UPSTASH_REDIS_URL, token: env.UPSTASH_REDIS_TOKEN });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const parts = path.split("/").filter(Boolean);
    const redis = getRedis(env);

    // 首页
    if (request.method === "GET" && path === "/") {
      return new Response(PAGE, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 校验上传密码（轻量，不传文件）
    if (request.method === "POST" && path === "/api/verify-upload-password") {
      if (request.headers.get("X-Upload-Password") !== env.UPLOAD_PASSWORD) {
        return json({ ok: false, error: "上传密码错误" }, 401);
      }
      return json({ ok: true });
    }

    // 上传（需上传密码）
    if (request.method === "POST" && path === "/api/upload") {
      if (request.headers.get("X-Upload-Password") !== env.UPLOAD_PASSWORD) {
        return json({ error: "上传密码错误" }, 401);
      }

      let formData;
      try {
        formData = await request.formData();
      } catch {
        return json({ error: "请求格式错误" }, 400);
      }

      const file = formData.get("file");
      if (!file || typeof file === "string") {
        return json({ error: "缺少文件" }, 400);
      }
      if (file.size > MAX_SIZE) {
        return json({ error: "文件超过 25 MiB 限制" }, 413);
      }

      const id = crypto.randomUUID().replace(/-/g, "");
      const name = file.name || "unnamed";

      await env.NETDISK_KV.put(id, file.stream(), {
        metadata: { name, size: file.size },
      });
      await redis.hset(`${PREFIX}file:${id}`, {
        name,
        size: file.size,
        uploadedAt: Date.now(),
      });
      await redis.sadd(`${PREFIX}index`, id);

      return json({
        id,
        url: `${url.origin}/f/${id}/${encodeURIComponent(name)}`,
      });
    }

    // 文件列表（公开）
    if (request.method === "GET" && path === "/api/list") {
      const ids = await redis.smembers(`${PREFIX}index`);
      if (!ids || ids.length === 0) return json({ files: [] });

      const pipeline = redis.pipeline();
      ids.forEach((id) => pipeline.hgetall(`${PREFIX}file:${id}`));
      const metas = await pipeline.exec();

      const files = ids
        .map((id, i) => {
          const m = metas[i] || {};
          const name = m.name || "unknown";
          return {
            id,
            name,
            size: Number(m.size) || 0,
            uploadedAt: Number(m.uploadedAt) || 0,
            url: `${url.origin}/f/${id}/${encodeURIComponent(name)}`,
          };
        })
        .filter((f) => f.uploadedAt > 0)
        .sort((a, b) => b.uploadedAt - a.uploadedAt);

      return json({ files });
    }

    // 存储统计（公开）
    if (request.method === "GET" && path === "/api/stats") {
      const ids = await redis.smembers(`${PREFIX}index`);
      let used = 0;

      if (ids && ids.length > 0) {
        const pipeline = redis.pipeline();
        ids.forEach((id) => pipeline.hget(`${PREFIX}file:${id}`, "size"));
        const sizes = await pipeline.exec();
        for (const s of sizes) {
          used += Number(s) || 0;
        }
      }

      return json({ used, total: STORAGE_TOTAL });
    }

    // 删除（需管理密码）
    if (
      request.method === "DELETE" &&
      parts[0] === "api" &&
      parts[1] === "delete" &&
      parts[2]
    ) {
      if (request.headers.get("X-Manage-Password") !== env.MANAGE_PASSWORD) {
        return json({ error: "管理密码错误" }, 401);
      }

      const id = parts[2];
      await env.NETDISK_KV.delete(id);
      await redis.del(`${PREFIX}file:${id}`);
      await redis.srem(`${PREFIX}index`, id);
      return json({ deleted: id });
    }

    // 下载（公开）
    if (request.method === "GET" && parts[0] === "f" && parts.length >= 3) {
      const id = parts[1];
      const { value, metadata } = await env.NETDISK_KV.getWithMetadata(id, {
        type: "stream",
      });
      if (!value) {
        return new Response("文件不存在", { status: 404 });
      }

      const headers = new Headers();
      headers.set("Content-Type", "application/octet-stream");
      const name = metadata?.name || "download";
      headers.set(
        "Content-Disposition",
        `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
      );
      return new Response(value, { headers });
    }

    return new Response("Not Found", { status: 404 });
  },
};