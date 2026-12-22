<div align="center">

<img width="88" src="design/opendesign-landing/logo.png" alt="Aiming Cookie" />

# Aiming Cookie

**An AI aim coach for KovaaK's players**

[![Latest release](https://img.shields.io/github/v/release/Clickist/Aiming-cookie)](https://github.com/Clickist/Aiming-cookie/releases/latest)
[![Windows 10/11 x64](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078D6)](https://aimingcookie.com/en/)
[![Source license](https://img.shields.io/badge/license-GPL--3.0--or--later-blue)](LICENSE)

[简体中文](README.md) · **English**

[Download for Windows](https://aimingcookie.com/en/) · [Release notes](https://github.com/Clickist/Aiming-cookie/releases) · [Build from source](docs/DEVELOPMENT.md)

</div>

Your crosshair passed right over the target. How did you miss? Maybe you clicked a fraction too early. Maybe you overshot and only crossed the center on the way back. Your accuracy percentage alone can't tell you which happened.

Aiming Cookie lines up mouse movement, target positions and shots on one timeline. After each run, the AI coach walks you through the data. Jump to the moment in the recording, check what your hand did and pick one thing to practice on the next run.

## Review your first run

You'll need **64-bit Windows 10 or 11** and [KovaaK's on Steam](https://store.steampowered.com/app/824270/KovaaKs/). You play in KovaaK's while Aiming Cookie records in the background.

1. [Download the Windows app](https://aimingcookie.com/en/) and follow the two-step setup. Sign up for trial credits or connect your own model provider with an API key.
2. Leave Aiming Cookie running and finish a familiar scenario in KovaaK's. Switch back to Aiming Cookie for your automatic review.
3. Select a timestamp in the coach's reply to jump to the replay. Pick one adjustment, repeat the scenario and compare the trend chart and both recordings.

## What to ask the coach

| Drill | Try asking | Watch for |
| --- | --- | --- |
| Static clicking | Can you show me two shots where I overshot? | Where the flick first stopped and whether you pulled back before clicking |
| Dynamic clicking | Do I tend to shoot behind targets moving sideways? | Where the crosshair was at the click relative to the direction of travel |
| Continuous tracking | Which direction change threw me off here? | How long you kept moving the old way after the target reversed |
| Target switching | Where am I losing time between kills? | The pause before moving off one target and the corrections near the next |

Use your next run to test the advice. For example, if you tend to overshoot, keep the scenario and sensitivity fixed and change only when you start slowing down near the end of a flick. Alongside your score, check whether you had to pull back less often before clicking.

## Data and privacy

- **Game data.** KovaaK's stats provide scores, hits and kills. Telemetry tracks target and crosshair positions over time so the app can measure shot and tracking errors.
- **Mouse input and video.** Windows Raw Input captures mouse movement. A recording of the training window lets you replay what you saw. The detail available for review depends on what was captured during that run.
- **Storage and network use.** Mouse records, recordings and analysis results are stored on your computer. When you use an online AI coach, the model service receives the conversation and relevant training information needed to answer. Manually submitting diagnostic logs also sends data. If you bring your own API key, your provider's rates and data policies apply.

## Windows releases and public source

For the updated workspace, automatic first-run review and replay navigation, use the [Windows release](https://github.com/Clickist/Aiming-cookie/releases/latest). See the [v1.5.0 release notes](https://github.com/Clickist/Aiming-cookie/releases/tag/v1.5.0) for details.

The public desktop client source here corresponds to **v1.4.23**, as shown in the [Tauri configuration](webapp/frontend/src-tauri/tauri.conf.json). Building it produces a different client from the newer installer. The badge above tracks the latest GitHub release.

- **Run and test** · The [development guide](docs/DEVELOPMENT.md) covers prerequisites, startup commands and tests (in Chinese).
- **Explore the code** · Follow the data from [telemetry capture](telemetry_capture/) through [run analysis](kovaak_tracker/) to the [coach runtime](webapp/coach-runtime/).
- **Author a knowledge pack** · Start with the [template](sdk/knowledge-pack/template/). Use the [data reference](sdk/knowledge-pack/docs/data-reference.en.md) and [pack specification](sdk/knowledge-pack/SPEC.en.md) to turn your coaching experience into rules the coach can use.

## License and credits

The source in this repository is licensed under [GPL-3.0-or-later](LICENSE). Thanks to [RefleK's](https://github.com/ARm8-2/refleks) and [pi](https://pi.dev). See [NOTICE](NOTICE) for third-party credits and licenses.

Aiming Cookie is an independent project with no affiliation with KovaaK's, Steam or Valve.
