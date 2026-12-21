# Tests and releases

## Tests before a merge

[`tests.yml`](../.github/workflows/tests.yml) runs on every pull request:

| Job | What it checks |
|---|---|
| Server | translations, known vulnerabilities in dependencies, API and P2P tests with real ffmpeg and Samba |
| UI | the Manul scenarios from `e2e/tests` in a real browser |
| Desktop (macOS, Windows, Linux) | unit tests, building the installers, starting the packaged app with its own server |
| Desktop app scenarios | the Manul scenarios from `e2e/desktop` and the voice recorder in the app itself |
| **All tests** | passes only if all of the above passed |

To make them required, open **Settings → Rules → Rulesets → New branch ruleset** on GitHub:

1. Set **Enforcement status** to *Active* and add the default branch as the target.
2. Turn on **Require a pull request before merging**.
3. Turn on **Require status checks to pass** and add **All tests**.
4. Leave **Block force pushes** on.

To try the pipeline without a pull request, push to a branch whose name starts with `ci/`.

## Releasing a version

1. Set the same version in `package.json`, `desktop/package.json` and `mobile/package.json`, then run `npm install --package-lock-only` in each of the three folders. A test fails if the versions differ.
2. Merge the change into `main`.
3. Tag it. The tag must be `v` plus the version:

```bash
git tag v1.0.1
```

```bash
git push zdybanka v1.0.1
```

(`zdybanka` is the name of the git remote; use yours.)

[`build.yml`](../.github/workflows/build.yml) runs the tests, builds all the apps and creates a GitHub release with `SHA256SUMS.txt`. Installed apps notice it within a day. They find their file by its name, so do not rename the files:

| System | File |
|---|---|
| macOS, Apple silicon | `Zdybanka-<version>-arm64.dmg` |
| macOS, Intel | `Zdybanka-<version>-x64.dmg` |
| Windows | `Zdybanka-Setup-<version>.exe` |
| Linux | `Zdybanka-<version>-x86_64.AppImage`, `Zdybanka-<version>-amd64.deb` |
| Android, arm64 | `Zdybanka-<version>-android-arm64.apk` |

The first Android build compiles Node.js and ffmpeg and can take several hours. Later builds take them from the cache.

## The Android signing key

Android installs a new version over the old one only if both have the same application id and are signed with **the same key**. If the key is lost, people have to uninstall the app, and the data on their phones goes with it. So:

- The key lives outside the repository: `~/.zdybanka/android-release.p12`, with the settings in `~/.zdybanka/android-signing.env`. **Back up the whole folder** in a safe place, for example in a password manager.
- `mobile/signing-cert.sha256` holds the fingerprint of the certificate. `npm run apk:release` refuses to produce an APK signed with any other key.
- The version code is computed from the version (`1.2.3` → `10203`), so each release is newer than the last.

For GitHub to sign the app, add three secrets under **Settings → Secrets and variables → Actions**:

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the key file as text, see the command below |
| `ANDROID_KEYSTORE_PASSWORD` | the same value as in `android-signing.env` |
| `ANDROID_KEY_ALIAS` | the same value as in `android-signing.env` |

This copies the key file as text to the clipboard on macOS:

```bash
base64 -i ~/.zdybanka/android-release.p12 | pbcopy
```

Without the secrets an ordinary build produces a debug APK that cannot update an installed app, and a release stops with an error.

If you build your own fork, create your own key, change the application id and put your fingerprint in `mobile/signing-cert.sha256`.
