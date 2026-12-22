# Aiming Cookie 开发导航

想在本机跑起来，先看[开发指南](DEVELOPMENT.md)。使用 Windows 安装包的玩家可以从[第一次复盘](../README.md#第一次复盘)开始。

## 跟着一局训练读代码

| 环节 | 入口 | 先看什么 |
| --- | --- | --- |
| 采集 | [telemetry_capture](../telemetry_capture/) · [导入说明](EXTERNAL_TELEMETRY_IMPORT.md) | 目标和准星数据如何进入应用 |
| 解析 | [kovaak_tracker](../kovaak_tracker/) · [样例](../examples/) | 如何读取成绩文件、计算动作指标 |
| 对局管理 | [webapp/backend](../webapp/backend/) | 成绩、录像和分析结果如何归到同一局 |
| 讲解 | [webapp/coach-runtime](../webapp/coach-runtime/) · [knowledge](../knowledge/) | 教练能查询哪些数据和知识 |
| 桌面界面 | [webapp/frontend](../webapp/frontend/) · [Tauri](../webapp/frontend/src-tauri/) | 从对话跳到回放，以及桌面采集的入口 |

## 常用任务

- **读懂数据或制作知识包**　[数据说明](../sdk/knowledge-pack/docs/data-reference.md) · [知识包规范](../sdk/knowledge-pack/SPEC.md) · [模板](../sdk/knowledge-pack/template/)
- **修改客户端**　[架构](ARCHITECTURE.md) · [界面交互](frontend-uiux-design.md) · [视觉规范](DESIGN-cursor.md) · [设计系统](design-system.md)
- **验证与打包**　[测试范围](testing-tiers.md) · [Windows 构建](RELEASE.md) · [版本说明](PROGRESS.md)
- **了解配套服务**　[服务目录](../services/) · [官网源码](../design/opendesign-landing/)
- **了解训练方法**　[瞄准运动学](aim-kinematics-research.md) · [教练理论](coach-theory-foundation.md) · [社区实践](coach-community-frontier.md) · [训练建议](coach-prescription-manual.md) · [视频研究笔记](research/youtube-aim-training.md)

[产品需求](PRD.md)和[路线图](ROADMAP.md)记录设计背景。已发布的功能以[发行说明](https://github.com/Clickist/Aiming-cookie/releases)为准。[归档](archive/)保留早期设计、技术验证和历史方案。
