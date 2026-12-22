<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/aiming-cookie-dark.png">
  <img src="docs/assets/aiming-cookie-light.png" width="100%" alt="Aiming Cookie · AI aim coach for KovaaK's">
</picture>

<div align="center">

[![Latest release](https://img.shields.io/github/v/release/Clickist/Aiming-cookie)](https://github.com/Clickist/Aiming-cookie/releases/latest)
[![Windows 10/11 x64](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078D6)](https://aimingcookie.com/en/)
[![Source license](https://img.shields.io/badge/license-GPL--3.0--or--later-blue)](LICENSE)

[简体中文](README.md) · **English**

[Download for Windows](https://github.com/Clickist/Aiming-cookie/releases/latest) · [Release notes](https://github.com/Clickist/Aiming-cookie/releases) · [Build from source](docs/DEVELOPMENT.md)

</div>

## “My flicks feel half a beat late.”

Are you slow to start, or are you braking too soon? Aiming Cookie lines up your mouse movement, target positions and shots. After a run in KovaaK's, click a timestamp in the coach's reply to replay that moment.

[![Selecting timestamps in the coach’s reply jumps to different moments in the recording](docs/assets/replay.en.gif)](https://aimingcookie.com/en/#video)

**[Try the interactive demo ↗](https://aimingcookie.com/en/#video)**　Recorded on the website using gameplay footage. The desktop interface varies by release.

### Two flicks from the same run

In this run of `1wall 6targets small`, the average flick took about **470 ms**. The player spent roughly **308 ms** of that slowing down. The coach picks out two moments to compare.

| Timestamp | What to look for |
| --- | --- |
| `00:04.8` | The crosshair comes to a clean stop on the target before the click. |
| `00:14.3` | Does the crosshair twitch back just before the shot? |

If you're deliberately slowing down to practice control, that may be the pace you want. If you're working on speed, keep your sensitivity fixed and try braking a little later. Check the next replay for fewer last-second corrections.

## Review your first run

You'll need **64-bit Windows 10 or 11** and [KovaaK's on Steam](https://store.steampowered.com/app/824270/KovaaKs/). You play in KovaaK's while Aiming Cookie records in the background.

1. [Download the Windows app](https://aimingcookie.com/en/) and follow the two-step setup. Sign up for trial credits or connect your own model provider with an API key.
2. Leave Aiming Cookie running and finish a familiar scenario in KovaaK's. Switch back to Aiming Cookie for your automatic review.
3. Select a timestamp in the coach's reply to jump to the replay. Pick one adjustment, repeat the scenario and compare the trend chart and both recordings.

<details>
<summary><strong>Questions to try in other drills</strong></summary>

| Drill | Try asking | Watch for |
| --- | --- | --- |
| Static clicking | Can you show me two shots where I overshot? | Where the flick first stopped and whether you pulled back before clicking |
| Dynamic clicking | Do I tend to shoot behind targets moving sideways? | Where the crosshair was at the click relative to the direction of travel |
| Continuous tracking | Which direction change threw me off here? | How long you kept moving the old way after the target reversed |
| Target switching | Where am I losing time between kills? | The pause before moving off one target and the corrections near the next |

</details>

## From a run to a review

[![Mouse input, telemetry, stats and video share a timeline for measurements, coaching and replay](docs/assets/flow.en.png)](docs/ARCHITECTURE.md)

- **Game data.** KovaaK's stats provide scores, hits and kills. Telemetry tracks target and crosshair positions over time so the app can measure shot and tracking errors.
- **Mouse input and video.** Windows Raw Input captures mouse movement. A recording of the training window lets you replay what you saw. The detail available for review depends on what was captured during that run.
- **Storage and network use.** Mouse records, recordings and analysis results are stored on your computer. When you use an online AI coach, the model service receives the conversation and relevant training information needed to answer. Manually submitting diagnostic logs also sends data. If you bring your own API key, your provider's rates and data policies apply.

## Public source and knowledge packs

The [latest Windows installer](https://github.com/Clickist/Aiming-cookie/releases/latest) includes the updated workspace and automatic first-run review introduced in [v1.5.0](https://github.com/Clickist/Aiming-cookie/releases/tag/v1.5.0). Building the [public desktop source](webapp/frontend/src-tauri/tauri.conf.json) here gives you v1.4.23, so features differ.

- **Run and test** · The [development guide](docs/DEVELOPMENT.md) covers prerequisites, startup commands and tests (in Chinese). See the [code map](docs/README.md) and [sample files](examples/).
- **Explore the code** · Follow the data from [telemetry capture](telemetry_capture/) through [run analysis](kovaak_tracker/) to the [coach runtime](webapp/coach-runtime/).
- **Author a knowledge pack** · Start with the [template](sdk/knowledge-pack/template/). Use the [data reference](sdk/knowledge-pack/docs/data-reference.en.md) and [pack specification](sdk/knowledge-pack/SPEC.en.md) to turn your coaching experience into rules the coach can use.

## License and credits

The source in this repository is licensed under [GPL-3.0-or-later](LICENSE). Thanks to [RefleK's](https://github.com/ARm8-2/refleks) and [pi](https://pi.dev). See [NOTICE](NOTICE) for third-party credits and licenses.

Aiming Cookie is an independent project with no affiliation with KovaaK's, Steam or Valve.
