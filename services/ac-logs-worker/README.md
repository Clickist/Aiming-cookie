# 诊断包接收服务

Cloudflare Worker 使用 R2 保存诊断包，使用 D1 记录索引。对应客户端入口为 [uploadDesktopCaptureDiagnostics](../../webapp/frontend/lib/desktop.ts)。

`POST /upload` 需要 `X-AC-Token` 请求头。请求体为 JSON，字段名采用 camelCase，包含 `schemaVersion` 和 `appVersion`。

| 状态码 | 含义 |
| --- | --- |
| 200 | 返回编号和字节数。重复提交返回原编号及 `duplicate: true` |
| 400 / 413 | 内容无效或包体过大 |
| 403 | 身份验证失败 |
| 429 / 503 | 触发频率限制或当日额度限制 |

从仓库根目录运行 `node --test services/ac-logs-worker/worker.test.mjs` 验证并发上传去重。
