# macOS installer upgrades

Upgrade the existing macOS app without creating ambiguous installations; register only the final app and unregister the installer-owned disk image app.
Branch: `fix/macos-installer-upgrades`. Delivery: ask-on-risk, one cohesive PR, estimated 350 authored changed lines. Runner: Node public-command installer fixtures and repository checks.

## Specs

- S1: "When I installed polakapi using curl I am having the following issue, the previous version wasn't deleted and the app in the application is not there. Let's review that and make an plan to fix this issue."
- S2: "I saw the previous version on the application on the spotlight I saw 2 version. Let's see how to fix this issue."
- S3: "Yes let's implement the fixes and let's make a PR on this fix."
- Accepted implementation scope: preserve explicit install directories; upgrade the one existing standard-location app in place; refuse ambiguous duplicates; prefer `/Applications` for fresh installations with actionable permission errors; validate bundle identity; preserve staged replacement/rollback; refresh final app registration and unregister only the installer-owned mounted source. Leave this machine's installed apps, Trash, settings, and unrelated registrations untouched during development.
- Verification: observe failing destination/registration fixtures before implementation; run installer suite, version alignment, shell syntax and repository checks. Independently verify installer/security risk. Native Spotlight evidence requires an isolated environment, not modification of the user's registrations.

## Tasks

- T1 [S1-S2] inline, implemented (verification partial): regression tests, installer, documentation, aligned patch version. Risk: items 2 and 5 (bundle identity and installer behavior). Commit: pending.
- T2 [S3] inline coordination, in progress: independent verification, native review if consented, commit and PR. Delegate verification because T1 changes an installer. Remote publication awaits explicit authorization of the GitHub credential/session. Commit: pending.

## Log

- L1: "When I installed polakapi using curl I am having the following issue, the previous version wasn't deleted and the app in the application is not there. Let's review that and make an plan to fix this issue."
- L2: "I saw the previous version on the application on the spotlight I saw 2 version. Let's see how to fix this issue."
- L3: "Yes let's implement the fixes and let's make a PR on this fix."
- Baseline: `f80fcd1`, version 0.22.1. Existing installer fixtures pass 15/15. Preserve pre-existing untracked `.atl/`. Current install is under the user's Applications folder; old Trash and missing mounted-DMG registrations exist, but the exact earlier Spotlight pair is unconfirmed.
- Implementation is authorized; no existing OpenSpec change was selected, and the OpenSpec CLI is unavailable. Use the repository's ODD workflow rather than creating an unrelated OpenSpec proposal.

- RED: baseline failed 6 of 8 initial macOS fixtures. GREEN: final installer suite 29 passed, 6 Windows-only skipped; 10 macOS scenarios pass, including native ditto/xattr preservation. Shell syntax, diff whitespace, changed-file formatting, and aligned version 0.22.2 checks pass.
- Differential: four Linux CLI cases have identical stdout/stderr/exit codes; 14 non-macOS fixture scenarios pass on baseline. An initial negative name filter incorrectly included macOS scenarios; corrected using --test-skip-pattern=macOS.
- Independent verifier: no introduced defects; six isolated probes pass. Parent reran registration ordering probe successfully and folded preservation/metadata/order probes into the existing fixture suite. Verifier scratch removed.
- Full checks: typecheck, ESLint, 19 Node script tests, Rust formatting pass. Repository formatting fails on pre-existing untracked .atl/.skill-registry.cache.json (unchanged). Vitest stalls before output, including a two-worker run and a bounded startup diagnostic; stopped only the test processes. Offline Clippy and Rust tests cannot resolve uncached rusqlite 0.41.1. No dependencies installed; initial pnpm command synchronized already-current dependencies without tracked lockfile changes.
- Native Spotlight UI and published curl-command incident remain unverified: no live registration mutations or public release download were authorized for testing. Native ditto/xattr operations used scratch only. These limitations must be disclosed in the PR, not represented as passing.
- Risk: items 2 and 5 (bundle identity validation and installer/delivery behavior). Rollback boundary: installer/tests/docs/version-only commit; user data is never part of it.
