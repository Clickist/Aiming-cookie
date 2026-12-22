# 配套服务

运行桌面客户端的本地分析无需部署这些服务。各目录包含独立的服务代码，自行部署时需要配置自己的资源和凭据。

| 服务 | 用途 |
| --- | --- |
| [ac-downloads-worker](ac-downloads-worker/) | 提供安装包与更新文件，区分下载和更新查询 |
| [ac-logs-worker](ac-logs-worker/) | 接收用户手动提交的诊断包 |
| [affiliate-worker](affiliate-worker/) | 为外设推荐查询购买链接 |
| [stats-worker](stats-worker/) | 记录官网浏览与下载点击 |

[旧版日志服务](legacy/ac-logs-server/)只保留作历史参考。官网页面在 [design/opendesign-landing](../design/opendesign-landing/)。
