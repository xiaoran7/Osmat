<p align="center">
  <img src="assets/brand/osma-icon.png" width="100" height="100" alt="Osma">
</p>
<h1 align="center">Osmat</h1>
<p align="center">
  <strong>Run an AI agent on your phone or computer</strong><br>
  Work with local files, or pick up a desktop coding session from your phone.
</p>
<p align="center">
  <a href="https://github.com/xiaoran7/Osmat/releases/latest"><img alt="GitHub Release" src="https://img.shields.io/github/v/release/xiaoran7/Osmat?label=Download&amp;color=e7ae5b&amp;labelColor=252430"></a>
  <a href="https://github.com/xiaoran7/Osmat/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/xiaoran7/Osmat/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-a9cdb9?labelColor=252430"></a>
</p>
<p align="center">
  <b>English</b> · <a href="README_CN.md">简体中文</a> · <a href="https://github.com/xiaoran7/Osmat/releases/latest">Download</a> · <a href="#quick-start">Quick start</a> · <a href="docs/00-INDEX.md">Docs</a> · <a href="#contribute">Contribute</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/osmat-desktop-dark.webp">
    <img src="docs/images/osmat-desktop.webp" width="76%" alt="Osmat desktop workspace">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/osmat-mobile-dark.webp">
    <img src="docs/images/osmat-mobile.webp" width="22%" alt="Osmat on Android">
  </picture>
</p>

## Quick start

| Platform | What to download | First step |
| --- | --- | --- |
| Android 8+ | [ARM64 APK](https://github.com/xiaoran7/Osmat/releases/latest) for phones, x86_64 APK for compatible emulators | [Connect a model and check permissions](docs/android.md) |
| Windows 10 / 11 | [Windows x64 ZIP](https://github.com/xiaoran7/Osmat/releases/latest) | Extract the entire archive and launch the desktop app. The local hub and runner are bundled. |
| Self-hosted web | [Source code](#run-from-source) | Start the hub and open the workspace in a browser. |

**Try a local task.** Open Settings → Connection & Models, add your model endpoint and API key, then choose a model in a new Osmat session. Open a project and try this prompt.

> Read the README and package scripts. How do I run the tests? Show me the commands and wait before running them.

**Continue from your phone.** Connect the Windows runner and the phone to the same [AgentHub](https://github.com/xiaoran7/agenthub) gateway. Pick the online workstation, open a supported Codex or Claude Code session and send a follow-up. The workstation runs the tools. You can read the output and handle approval requests on your phone.

## What runs where?

- **On Android** you can work with local files and the embedded Termux shell. Authorize Shizuku for supported app interactions. Payment and sign-in screens require you to take over. [Android guide](docs/android.md)
- **On Windows** the agent can inspect a project, edit files and run commands. Use `/compact` to save a checkpoint in a long conversation. [Tools and context](docs/harness.md)
- **On your server** a self-hosted hub stores sessions in SQLite and streams replies to the web workspace. Configure authentication before allowing connections from other machines. [Deployment files](deploy/)

Local sessions live on the host that runs them. The selected model service receives the context needed to answer. Remote text draft sync is opt-in.

## Run from source

Install Node.js 22.13+ and npm 10+. From the repository root, start the hub.

```bash
npm ci
npm run build
npm run dev
```

In a second terminal, run `npm run dev:web` and open the address Vite prints. The hub listens on `127.0.0.1:4390` by default.

[Architecture](docs/00-INDEX.md) · [Windows and Android builds (中文)](README_CN.md#快速起步quick-start) · [Changelog](CHANGELOG.md) · [Known limitations](TODO.md)

## Contribute

[Report a bug](https://github.com/xiaoran7/Osmat/issues/new?template=bug_report.yml) · [Suggest a feature](https://github.com/xiaoran7/Osmat/issues/new?template=feature_request.yml) · [Correct the docs](https://github.com/xiaoran7/Osmat/issues/new?template=documentation.yml)

English and Chinese are welcome. For a pull request, describe the user-visible change, update the changelog and run `npm run verify`. Include steps to reproduce the result and remove private details from logs and screenshots. [PR template](.github/pull_request_template.md)

## License and credits

Tanner maintains Osmat under the [MIT License](LICENSE). The workstation uses [AgentHub](vendor/agenthub), and Android integrates Shizuku and Termux. Pi and Hermes inform the agent loop and memory design. See the [upstream projects and licenses](README_CN.md#开源溯源与许可证).
