# Osmat Android AI agent with Shizuku and Termux

[Osmat](../README.md) is an open-source Android agent that can run its own model-driven tasks on the phone or connect to a computer workstation. The app's native runner calls the configured model API directly; it does not require a remote computer for standalone phone tasks.

## Install and connect a model

1. Open [Osmat releases](https://github.com/xiaoran7/Osmat/releases) and select the APK for your device from a release that provides it. ARM64 is the usual choice for a physical Android phone; x86_64 is intended for compatible emulators.
2. Open the app and use Settings → Connection & Models to configure an API endpoint and credentials for your model service.
3. Open a native Osmat session and select a model. Start with a harmless task, such as reading a scratch file or summarizing text you provide.

Android 8.0 (API 26) is the source build's minimum SDK. Actual tools and background availability depend on the Android version, device, OEM restrictions and permissions. APKs and optional components are version-specific; check the release notes before installing.

## Android app automation and phone tools

Osmat exposes different tools depending on the host and available permissions. Its model-led runner can select from initial tools and discover further tools when needed.

| Capability | Prerequisite / boundary |
| --- | --- |
| Open apps and handle media | Availability depends on system capabilities and granted permissions. |
| Read on-screen structure | The available assist or device-control capability determines what can be read. |
| Phone-use via Shizuku | Requires a connected Shizuku service and user authorization for relevant tools; supported actions depend on device state. |
| Local shell and files | The embedded Termux environment supplies a POSIX shell when its bootstrap is available. Workspace boundaries and approval rules apply. |
| Remote workstation tasks | Requires a configured compatible AgentHub gateway and online workstation. |

Install and configure [Shizuku](https://shizuku.rikka.app/) using its official instructions if your task needs it. Check the device/permission status inside Osmat and grant only the access needed. Do not enable elevated control simply to run a normal chat or file task.

The device-control boundary refuses protected payment/password surfaces and pauses operations that require the user's physical intervention. A locked phone, unavailable permission or OEM restriction can prevent an action. Background operation is optional and device-dependent; Osmat does not guarantee uninterrupted operation when Android suspends the app or service.

## Use your phone with a computer

Osmat can also be a remote client for supported coding sessions on a computer.

1. Set up a [self-hosted AgentHub gateway](https://github.com/xiaoran7/agenthub) and a compatible workstation runner.
2. Configure the gateway in Osmat's Connection & Models settings and sign in with your own account.
3. Select an available workstation session, or ask a native Osmat agent to delegate a small task to an eligible workstation. Check the returned status before sending another request.
4. Inspect the reply from the phone and continue the conversation. Remote execution and approvals depend on the runner's capabilities and connection state.

The computer must be online to execute remote work. Standalone phone conversations are stored on the phone; they are not automatically mirrored to a remote workstation. Remote text draft syncing is optional.

## Data and permissions

On-device agent execution is distinct from on-device model inference. When you configure a remote model API, relevant prompt and tool data are sent to that provider. Keep secrets out of test prompts and verify permissions before enabling app automation. Public releases do not provision model API keys, private push credentials or hosted gateways for you.

Implementation references: [Android privilege tiers](04-MOBILE-PRIVILEGE-TIERS.md), [embedded Termux and local session design](09-DEEP-DIVE-ANDROID-APK-TERMUX-AND-PII.md), [agent execution and memory](03-ADAPTIVE-HARNESS.md).

[Back to Osmat](../README.md) | [简体中文](../README_CN.md)
