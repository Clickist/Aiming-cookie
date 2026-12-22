# 安装包下载与更新统计

Worker 从 R2 读取文件，支持分段请求。D1 记录 GET 请求，HEAD 不计入。下载请求数与安装用户数口径不同。

## 计数口径

| kind | 含义 | 是否算"下载量" |
|---|---|---|
| `installer` | `*-setup.exe` 安装包 | ✅ 是 |
| `update_check` | `latest.json` 更新检查轮询 | ❌ 单列 |
| `sig` | `.sig` 签名文件（更新器配套） | ❌ 单列 |
| `other` | 其他对象 | ❌ 单列 |

- 断点续传/分段下载每段各记一行（`has_range=1`）；**主口径 = `has_range=0`**。
- 版本号从文件名解析（兼容 `Aiming.Cookie_0.1.10` 与 `Aiming_Cookie_1.2.2` 两种历史命名）。
- 另存国家（`request.cf.country`）与 UA 前 200 字符，便于过滤爬虫/脚本。
