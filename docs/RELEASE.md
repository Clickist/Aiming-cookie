# 从公开源码构建 Windows 客户端

使用现成安装包请前往 [GitHub Releases](https://github.com/Clickist/Aiming-cookie/releases/latest)。[公开源码的版本](PROGRESS.md)可能与最新版不同。

## 本地构建

按[开发指南](DEVELOPMENT.md)准备 Windows 环境、Python 依赖、前端和教练运行时。先验证开发版能正常启动。桌面构建使用 Rust 的 x64 MSVC 工具链。

在仓库根目录打开 PowerShell。若只需在本机验证，使用未签名构建。

```powershell
powershell -NoProfile -File scripts\build-windows-installer.ps1 -Unsigned
```

安装包输出到 `webapp/frontend/src-tauri/target/release/bundle/nsis/`。这个脚本会先重建并测试运行时，再打包桌面客户端。未签名本地包无法替代已签名的更新产物。

## 版本与更新日志

[前端包](../webapp/frontend/package.json)、[Tauri 配置](../webapp/frontend/src-tauri/tauri.conf.json)、[Cargo 清单](../webapp/frontend/src-tauri/Cargo.toml)及锁文件中的客户端版本需要一致。官网的[更新日志](../design/opendesign-landing/changelog.json)另行维护。

```powershell
npm --prefix webapp/frontend run sync-changelog
node design/opendesign-landing/scripts/render-changelog.mjs
```

## 验证安装包

在独立测试环境中安装，核对客户端版本和运行时。按[测试清单](testing-tiers.md)检查首启、采集、复盘和回放。涉及窗口变化时，确认切换窗口前后录像仍能播放，教练引用的时间对应正确画面。涉及分析时，把讲解中的数字与同一局的原始记录比对。
