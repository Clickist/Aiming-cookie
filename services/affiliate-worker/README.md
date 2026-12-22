# 外设购买链接查询

根据鼠标品牌和型号查询电商平台的推广链接。联盟凭据保存在服务端，客户端只接收查询结果。

## API

- `GET /health` → `{ok, tb, pdd, kv}`（布尔，不回显密钥）
- `POST /links`，header `x-ac-token`，body：

```json
{ "items": [ { "brand": "Logitech", "model": "G Pro X Superlight 2", "variant": "SE" } ] }
```

- 返回：`{ "results": [ { "q", "taobao": {title, price, sales, url} | {miss, reason}, "pdd": 同形 } ] }`
- `GET /debug?q=...`（同 token）：返回淘宝原始响应结构，排查选品问题用。
- 最多 6 个 item/次；taobao 命中缓存 7 天，miss 缓存 24h（KV，key 前缀 v2:）。

## 选品规则（worker.js）

配件词过滤（不能用裸"线"字，"无线鼠标"会全中枪）→ 类目/标题须含"鼠标" →
两级标题匹配（严格=全部型号词命中；放宽=一半以上且品牌对）→ 按 `annual_vol` 销量排序。
型号词支持中文俗名映射（viper→毒蝰、gpw→狗屁王等，见 `MODEL_CN`）。

## 部署

```bash
cd services/affiliate-worker
npx wrangler deploy        # 自定义域名 affiliate.example.invalid（workers.dev 已关，国内不可达）
```

Secrets（wrangler secret put <NAME>）：`TB_APP_KEY` `TB_APP_SECRET` `TB_ADZONE_ID`
`PDD_CLIENT_ID` `PDD_CLIENT_SECRET` `PDD_PID` `AC_SHARED_TOKEN`。
凭证由维护者本地保存，不随仓库分发。

## 冒烟

```bash
curl -q -X POST https://affiliate.example.invalid/links \
  -H "Content-Type: application/json" -H "x-ac-token: <token>" \
  -d '{"items":[{"brand":"Logitech","model":"G304"}]}'
```
