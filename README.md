<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/aiming-cookie-dark.png">
  <img src="docs/assets/aiming-cookie-light.png" width="100%" alt="Aiming Cookie · AI aim coach for KovaaK's">
</picture>

<div align="center">

[![最新发行版](https://img.shields.io/github/v/release/Clickist/Aiming-cookie)](https://github.com/Clickist/Aiming-cookie/releases/latest)
[![Windows 10/11 x64](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078D6)](https://aimingcookie.com/)
[![源码许可](https://img.shields.io/badge/license-GPL--3.0--or--later-blue)](LICENSE)

**简体中文** · [English](README.en.md)

[下载 Windows 版](https://github.com/Clickist/Aiming-cookie/releases/latest) · [更新日志](https://github.com/Clickist/Aiming-cookie/releases) · [从源码运行](docs/DEVELOPMENT.md)

</div>

## “我最近练静态点击，总是慢半拍。”

是起手慢，还是快到靶子时收得太早？Aiming Cookie 是给 KovaaK's 玩家用的 AI 瞄准教练。它把鼠标动作、靶子位置和开枪时刻对齐。打完一局，点教练回复里的时间，就能回到那一枪。

[![官网演示，点击教练回复中的不同时间点，左侧录像随之跳转](docs/assets/replay.zh.gif)](https://aimingcookie.com/#video)

**[在官网亲自试试 ↗](https://aimingcookie.com/#video)**　上图录自官网交互演示，使用训练录像。桌面版界面以安装版本为准。

### 同一局，两次甩枪

在这局 `1wall 6targets small` 里，玩家平均每次甩枪用时约 **470 毫秒**，其中约 **308 毫秒**都在减速。教练让他对比两段回放。

| 时间 | 看这一瞬间 |
| --- | --- |
| `00:04.8` | 准星干脆地停在靶上，随后开枪。 |
| `00:14.3` | 快到靶子时，准星有没有往回抖一下，才点下去？ |

如果你是在刻意放慢练稳定性，这可能正是你想要的动作。如果你想提速，下一局可以保持灵敏度不变，试着把减速时机往后放一点。再看回放，确认最后那一下修正有没有变少。

## 第一次复盘

准备一台 **Windows 10 或 11 的 64 位电脑**，并在 Steam 上安装 [KovaaK's](https://store.steampowered.com/app/824270/KovaaKs/)。训练在 KovaaK's 里完成，Aiming Cookie 在后台记录，局后复盘。

1. 从[官网](https://aimingcookie.com/)下载安装，按两步引导完成设置。注册可获得 AI 教练试用额度，也可以配置自己的模型 API Key。
2. 保持 Aiming Cookie 运行，在 KovaaK's 里选一个熟悉的场景，完整打一局。结束后回到 Aiming Cookie，查看自动生成的复盘。
3. 从教练回复里的时间点跳到回放。挑一个你想改的动作，再打一次同场景，结合趋势图和两局录像看变化。

<details>
<summary><strong>换个场景，怎么问教练？</strong></summary>

| 训练场景 | 可以直接问 | 回看时留意 |
| --- | --- | --- |
| 静态点靶 | 哪几枪甩过头了？挑两枪给我看。 | 准星第一次停在哪，开枪前有没有往回拉 |
| 动态点靶 | 靶子横移时，我经常打在它身后吗？ | 开枪瞬间，准星相对靶子移动方向的位置 |
| 持续跟枪 | 这段跟丢了，是从哪次变向开始的？ | 靶子变向后，准星还沿原方向走了多久 |
| 转火 | 从上一个靶切到下一个靶，时间主要花在哪？ | 击杀后多久开始移动，到下一个靶附近又修了几次 |

</details>

## 一局训练怎样变成复盘

[![鼠标原始输入、游戏遥测、成绩与录像按时间对齐，计算偏差和节奏，供教练讲解与回看](docs/assets/flow.zh.png)](docs/ARCHITECTURE.md)

- **游戏数据**　KovaaK's 的成绩记录提供得分、命中和击杀信息。游戏遥测记录靶子和准星随时间的位置变化，用来分析开枪偏差和跟枪误差。
- **鼠标和录像**　Windows Raw Input 记录鼠标的原始移动，训练窗口录像让你回看当时的画面。具体能复盘到哪一步，取决于这局采集到了哪些数据。
- **存储与联网**　鼠标记录、录像和分析结果保存在本机。使用在线 AI 教练时，模型服务会收到生成回复所需的对话和相关训练信息。手动上传诊断日志也会发送数据。使用自己的 API Key 时，费用和数据处理方式以所选服务商为准。

## 公开源码与知识包

[最新 Windows 安装包](https://github.com/Clickist/Aiming-cookie/releases/latest)包含新版工作台和首局自动复盘，见 [v1.5.0 发布说明](https://github.com/Clickist/Aiming-cookie/releases/tag/v1.5.0)。本仓桌面源码对应 [v1.4.23](webapp/frontend/src-tauri/tauri.conf.json)，从源码构建与下载新版安装包的体验有差异。

- **运行和测试** · [开发指南](docs/DEVELOPMENT.md) 包含环境配置、启动命令和测试方法。另见[代码地图](docs/README.md)和[样例数据](examples/)。
- **读代码** · 从[遥测采集](telemetry_capture/)到[对局分析](kovaak_tracker/)，再看[教练运行时](webapp/coach-runtime/)如何使用分析结果。
- **制作知识包** · 从[模板](sdk/knowledge-pack/template/)入手，对照[数据说明](sdk/knowledge-pack/docs/data-reference.md)和[知识包规范](sdk/knowledge-pack/SPEC.md)，把自己的训练经验写成教练可用的规则。

## 许可与致谢

本仓库源码按 [GPL-3.0-or-later](LICENSE) 发布。感谢 [RefleK's](https://github.com/ARm8-2/refleks) 和 [pi](https://pi.dev)，第三方代码来源与许可详见 [NOTICE](NOTICE)。

Aiming Cookie 是独立项目，与 KovaaK's、Steam 或 Valve 无隶属关系。
