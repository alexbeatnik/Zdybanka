# Security

## Reporting a vulnerability

Please do not open a public issue. Use **Security → Report a vulnerability** on the repository page: only the maintainer sees the report. Say which version and system you use, what an attacker can do, and how to reproduce it. Do not attach real databases, keys or passwords.

Fixes go into the latest version, so please check that the problem still exists there.

## How Zdybanka is meant to be used

Zdybanka is made for a home network. Each device keeps its own database, and there is no central server.

- **Do not expose it to the internet as it is.** In the home network the web client and the API use plain HTTP. If you need access from outside, use a VPN, or a reverse proxy with HTTPS.
- **One device has one account, its owner.** Nobody else can sign up on it after that. Create the account right after the first start, or set `REGISTRATION=closed` so that it can be created only on the device itself.
- **The device itself must be trusted.** Whoever can read the data folder can read the messages stored in it, the device keys and the password of a connected NAS. Turn on disk encryption.
- **Passwords** are stored as salted hashes. Sign-in attempts are limited.
- **Exchange between devices** is encrypted, and every record is signed. Two people confirm the same six-digit code before their devices trust each other. The protocol is described in [docs/P2P.md](docs/P2P.md) (in Ukrainian).
- **Podcasts.** A search sends only the text of the query to Apple’s open directory. Feeds, covers and audio are loaded from the podcast’s own site by the device that runs the server. Feed addresses come from strangers, so the server refuses the ones that lead into the home network. `PODCASTS=0` turns podcasts off.
- **Update check.** Once a day the app asks GitHub for the latest release number. It sends no account data, downloads nothing by itself and can be turned off in Settings, or with `UPDATE_CHECK=0` on a server.

## Downloads

Get the apps only from [Releases](https://github.com/alexbeatnik/Zdybanka/releases). Every release has a `SHA256SUMS.txt`:

```bash
shasum -a 256 --check --ignore-missing SHA256SUMS.txt
```

The Android app is signed with one permanent key. The SHA-256 fingerprint of its certificate is in [mobile/signing-cert.sha256](mobile/signing-cert.sha256). The macOS and Windows builds are not signed with a developer certificate, so the system warns you the first time you open them.
