<div align="center">

<img width="88" src="design/opendesign-landing/logo.png" alt="Aiming Cookie" />

# Aiming Cookie

**给 KovaaK's 玩家用的 AI 瞄准教练**

[![最新发行版](https://img.shields.io/github/v/release/Clickist/Aiming-cookie)](https://github.com/Clickist/Aiming-cookie/releases/latest)
[![Windows 10/11 x64](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078D6)](https://aimingcookie.com/)
[![源码许可](https://img.shields.io/badge/license-GPL--3.0--or--later-blue)](LICENSE)

**简体中文** · [English](README.en.md)

[下载 Windows 版](https://aimingcookie.com/) · [更新日志](https://github.com/Clickist/Aiming-cookie/releases) · [从源码运行](docs/DEVELOPMENT.md)

</div>

甩枪时，准星明明碰到了靶，为什么还是空了？可能是开枪早了一点，也可能是甩过头，拉回来时才经过靶心。只看命中率，很难分清这两种情况。

Aiming Cookie 把鼠标动作、靶子位置和开枪时刻放在同一条时间线上。打完一局，AI 教练会结合这局的数据讲解。你可以跳到对应的录像片段，看看当时手上做了什么，再选一个动作，下一局专门练它。

## 第一次复盘

准备一台 **Windows 10 或 11 的 64 位电脑**，并在 Steam 上安装 [KovaaK's](https://store.steampowered.com/app/824270/KovaaKs/)。训练在 KovaaK's 里完成，Aiming Cookie 在后台记录，局后复盘。

1. 从[官网](https://aimingcookie.com/)下载安装，按两步引导完成设置。注册可获得 AI 教练试用额度，也可以配置自己的模型 API Key。
2. 保持 Aiming Cookie 运行，在 KovaaK's 里选一个熟悉的场景，完整打一局。结束后回到 Aiming Cookie，查看自动生成的复盘。
3. 从教练回复里的时间点跳到回放。挑一个你想改的动作，再打一次同场景，结合趋势图和两局录像看变化。

## 怎么问教练

| 训练场景 | 可以直接问 | 回看时留意 |
| --- | --- | --- |
| 静态点靶 | 哪几枪甩过头了？挑两枪给我看。 | 准星第一次停在哪，开枪前有没有往回拉 |
| 动态点靶 | 靶子横移时，我经常打在它身后吗？ | 开枪瞬间，准星相对靶子移动方向的位置 |
| 持续跟枪 | 这段跟丢了，是从哪次变向开始的？ | 靶子变向后，准星还沿原方向走了多久 |
| 转火 | 从上一个靶切到下一个靶，时间主要花在哪？ | 击杀后多久开始移动，到下一个靶附近又修了几次 |

教练的建议可以用下一局来检验。比如想减少甩过头，可以先固定场景和灵敏度，只调整甩枪末段的减速时机。复测时，除了分数，也看看开枪前往回拉的次数有没有减少。

## 数据从哪里来

- **游戏数据**。KovaaK's 的成绩记录提供得分、命中和击杀信息。游戏遥测记录靶子和准星随时间的位置变化，用来分析开枪偏差和跟枪误差。
- **鼠标和录像**。Windows Raw Input 记录鼠标的原始移动，训练窗口录像让你回看当时的画面。具体能复盘到哪一步，取决于这局采集到了哪些数据。
- **存储与联网**。鼠标记录、录像和分析结果保存在本机。使用在线 AI 教练时，模型服务会收到生成回复所需的对话和相关训练信息。手动上传诊断日志也会发送数据。使用自己的 API Key 时，费用和数据处理方式以所选服务商为准。

## 下载版与公开源码

想体验新版工作台、首局自动复盘和回放跳转，请使用 [Windows 发行版](https://github.com/Clickist/Aiming-cookie/releases/latest)。这些变化见 [v1.5.0 发布说明](https://github.com/Clickist/Aiming-cookie/releases/tag/v1.5.0)。

本仓库公开的桌面客户端源码对应 **v1.4.23**，版本号见 [Tauri 配置](webapp/frontend/src-tauri/tauri.conf.json)。从这里构建的客户端与新版安装包有差异。顶部版本徽章跟随 GitHub 最新发行版。

- **运行和测试** · [开发指南](docs/DEVELOPMENT.md) 包含环境配置、启动命令和测试方法。
- **读代码** · 从[遥测采集](telemetry_capture/)到[对局分析](kovaak_tracker/)，再看[教练运行时](webapp/coach-runtime/)如何使用分析结果。
- **制作知识包** · 从[模板](sdk/knowledge-pack/template/)入手，对照[数据说明](sdk/knowledge-pack/docs/data-reference.md)和[知识包规范](sdk/knowledge-pack/SPEC.md)，把自己的训练经验写成教练可用的规则。

## 许可与致谢

本仓库源码按 [GPL-3.0-or-later](LICENSE) 发布。感谢 [RefleK's](https://github.com/ARm8-2/refleks) 和 [pi](https://pi.dev)，第三方代码来源与许可详见 [NOTICE](NOTICE)。

Aiming Cookie 是独立项目，与 KovaaK's、Steam 或 Valve 无隶属关系。
