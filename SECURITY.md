# Security policy

Lima Desktop runs as you, on your computer, and reads what VMs and containers tell it. Those may run code you don't trust, so what one of them could do to your computer through the app matters.

## Reporting a vulnerability

Please report it privately through GitHub: the repository's **Security** tab, then **Report a vulnerability**. Don't open a public issue for anything you think is exploitable.

Say what you saw, how to reproduce it, and which version of the app, Lima and operating system you were on.

## What counts

- **A VM or container affecting your computer**: running a command, reading or writing a file, or making the app do something you didn't ask for.
- **One VM or container affecting another** through the app, or passing for it.
- **Script running in the app's window**, or anything about your VMs leaving your computer.
- **A VM or container crashing the app** or using up your computer's memory or disk through what it reports.

[docs/security.md](./docs/security.md) says what the app trusts, the rules that follow from it, and the limits accepted for now.

## Supported versions

The app is young: only the [latest release](https://github.com/daaain/lima-desktop/releases/latest) gets fixes.
