# Install polakapi on macOS or Linux

The POSIX installer fetches a published, versioned release and checks its SHA-256 digest before installing. It does not remove macOS quarantine, request elevated privileges, or bypass platform protections. Run the command for your platform from a terminal.

## Install or upgrade

Install the latest stable release:

```sh
curl -fsSL https://github.com/rafaelje/polakapi/releases/latest/download/install.sh | sh
```

Pin a version or choose an application directory:

```sh
sh install.sh --version 1.2.3
sh install.sh --install-dir "$HOME/.local/opt/polakapi"
```

The same command reinstalls or upgrades an existing installation. Close polakapi before replacing a running app. Linux installs an AppImage under `~/.local/opt/polakapi`, with a launcher in `~/.local/bin` and a desktop entry in the XDG applications directory. Add `~/.local/bin` to `PATH` if needed.

### macOS destination and Spotlight

The installer upgrades an existing `polakapi.app` in `/Applications` or `~/Applications` in place. Fresh installations use `/Applications`. If both locations contain an app, installation stops without changing either copy; choose the intended destination explicitly. Custom installations always require their original `--install-dir` when upgrading.

If the destination is not writable, obtain access to that location or explicitly choose a writable directory. The installer never silently installs a second copy as a fallback. For a current-user installation:

```sh
curl -fsSL https://github.com/rafaelje/polakapi/releases/latest/download/install.sh | sh -s -- --install-dir "$HOME/Applications"
```

Existing and downloaded bundles must identify themselves as `com.rafaelje.polakapi`. The replacement is staged and verified before the previous app is removed; activation failure restores the previous app. Settings and workspaces are not changed.

After replacement, the installer refreshes the installed app's macOS registration and unregisters only the source app on its temporary disk image. Registration failure produces a warning without undoing a successful installation. Spotlight may take time to reflect the change. The installer does not reset the system application database, remove Trash entries, or delete other app copies. If duplicates remain, inspect their paths before removing anything; an old disk-image or Trash entry is not evidence of a second active installation.

## Inspect a release before installing

A versioned release directory contains `manifest.tsv`, `release-version.txt`, and the platform package. The installer validates the manifest as data and verifies the selected asset checksum before replacing an installation. To inspect without installing, download the release manifest and compare the listed digest with the asset using `shasum -a 256` or `sha256sum`.

For a local test release, `--source URL` accepts HTTPS or an explicit loopback HTTP URL. It selects a complete release directory; when combined with `--version`, the manifest must match that version.

## Uninstall

Remove the app and user shortcuts for the platform:

- macOS: remove the installed `polakapi.app` from `/Applications`, `~/Applications`, or your explicitly chosen directory.
- Linux: remove `~/.local/opt/polakapi/polakapi.AppImage`, `~/.local/bin/polakapi`, and `~/.local/share/applications/polakapi.desktop` (or their configured locations).

The installer does not remove user data.

## Platform notes

The initial packages support universal macOS and x64 Linux. Git Bash delegates to the verified PowerShell installer with process-scoped `RemoteSigned`; saved execution policies are unchanged and Group Policy still takes precedence. See the [Windows policy details](install-windows.md#git-bash). WSL is refused so users can choose the native Windows installer explicitly. Unsupported operating systems and architectures are rejected. macOS packages use ad-hoc signing and may still be subject to macOS security prompts.
