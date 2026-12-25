# Osmat — Open-source AI agent for Android, Windows and Web

<img src="assets/brand/osmat-logo.svg" alt="Osmat logo" width="96">

Run an AI agent on your own devices, automate Android apps and continue coding sessions on your computer from your phone. Osmat combines a configurable agent harness with a native Android app, a Windows desktop app and a self-hosted web workspace.

[English](README.md) | [简体中文](README_CN.md) | **[Download](https://github.com/xiaoran7/Osmat/releases/latest)** | [All releases](https://github.com/xiaoran7/Osmat/releases) | [Documentation](docs/00-INDEX.md)

## What can you do with Osmat?

- **Android phone-use agent:** use a configured model to read the screen, work with apps and run permitted shell commands on the phone. Shizuku and the embedded Termux environment provide device tools; permissions and device state determine which tools are available.
- **Remote coding sessions:** connect to your own [AgentHub](https://github.com/xiaoran7/agenthub) workstation to follow supported Codex and Claude Code sessions, send follow-up requests and handle supported approvals. The coding agent runs on the workstation.
- **Independent agent workspace:** work with files, shell tools, memory, skills and context checkpoints on Android or through the desktop hub. Choose your model service and use your own API endpoint and credentials.
- **Configurable agent harness:** start with a Pi-inspired model-led loop and on-demand tool discovery. Desktop workflows can opt into guarded execution or multi-agent DAG orchestration. See [how the harness works](docs/harness.md).

Osmat can run its own agent or connect to an existing coding agent. AgentHub focuses on remote access to coding runtimes; Osmat adds its own runtime and device-facing tools.

## Download and run

| Platform | Get started |
| --- | --- |
| Android 8.0+ (ARM64) | Open the [latest release](https://github.com/xiaoran7/Osmat/releases/latest) and select the ARM64 APK if it is provided. See the [Android setup and permissions guide](docs/android.md). |
| Windows 10/11 (x64) | Select the Windows installer from the [latest release](https://github.com/xiaoran7/Osmat/releases/latest) if available. The installer includes the desktop host and its local hub and runner. |
| Self-hosted web | Build and run the local hub and web workspace from source using the commands below. |

Release assets and capabilities may differ from the development branch. Check the release notes for the exact version and bundled components. Public builds do not include a preconfigured hosted gateway, model service credentials or private push settings.

### First task

1. Open Osmat and configure your model service in Settings → Connection & Models.
2. Start a new session, choose a model and ask a small, read-only question about a file or app you control.
3. On Android, enable only the permissions needed for the task. On Windows, start with a separate test workspace.
4. To use a computer from your phone, set up a compatible AgentHub gateway and workstation, then add the gateway in Osmat. Native phone sessions can remain on the phone when the workstation is not connected.

See the [Android guide](docs/android.md) for direct model access, permission boundaries and remote sessions.

### Build the web workspace from source

Requirements: Node.js 22.13+ and npm 10+. From a checkout of this repository:

```bash
npm ci
npm run build
npm run dev
```

Open a second terminal in the same checkout and run:

```bash
npm run dev:web
```

Open the local web address printed by Vite. The development web workspace connects to the hub; configure a model service before starting an agent. Use an authenticated, trusted deployment if you expose your hub beyond your local machine. The version-specific Docker build files are in [deploy/](deploy/).

For the Windows desktop build, Android build prerequisites, ACP integration and update configuration, see [中文完整开发说明](README_CN.md#快速起步quick-start). The repository uses `npm run verify` as its standard Node workspace gate.

## How it works

| Component | Role |
| --- | --- |
| Android | Native host, direct model API calls, device permissions, embedded Termux and local session storage |
| Windows | Tauri desktop host, local hub, runner and permission-bounded browser/desktop tools |
| Web / Hub | React workspace, Node.js hub, SQLite session storage and streaming |
| Agent core | Shared protocol, tool discovery, memory, context compaction and execution modes |

The [architecture index](docs/00-INDEX.md) describes the monorepo and technical boundaries. In native sessions the agent uses the configured model service for inference; running the agent on your phone does not imply that model inference is offline or that data never leaves the device.

### Privacy and control

- Local sessions and workspace memory are stored on their respective hosts. Requests to configured model providers and opt-in remote features send the necessary data to those services.
- Android device operations are permission-gated. Payment/password surfaces are blocked by the device layer, and sensitive interactions are handed back to the user.
- Windows desktop and isolated browser tools are subject to host-side controls. Remote sessions and draft synchronization depend on gateway configuration; remote text draft sync is opt-in.
- Use the [security and privilege documentation](docs/04-MOBILE-PRIVILEGE-TIERS.md) and [Windows design notes](docs/08-DEEP-DIVE-WINDOWS-DESKTOP-AND-MEMORY.md) to understand the restrictions before enabling tools.

## Documentation

- [Android AI agent with Shizuku and Termux](docs/android.md)
- [Agent harness: model-led and guarded execution](docs/harness.md)
- [Full architecture and engineering documentation](docs/00-INDEX.md)
- [中文完整说明](README_CN.md)
- [Changelog](CHANGELOG.md) and [known work / TODO](TODO.md)

If you report an issue, include the Osmat version, platform, relevant gateway or runner version, and a minimal reproduction. Remove account details, credentials and private workspace information from any logs or screenshots.

## License and credits

Osmat is maintained by Tanner and released under the [MIT License](LICENSE). It independently implements its agent runtime and integrates open-source components including AgentHub, Shizuku and Termux. Pi and other projects inform the design; the Oh My OpenAgent mechanisms are studied through public architecture descriptions and independently implemented.

See the [full attribution and licensing notes](README_CN.md#开源溯源与许可证) and the respective upstream license files.
