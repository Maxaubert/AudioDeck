# Audit fixes plan (2026-12-17)

Source: research audit 2026-12-17 (issues #37 to #44). 45 findings, grouped into 8 PRs.
Each PR: branch, typecheck, unit tests, full headless e2e, local install, then a merge question.
Finding numbers refer to the audit report.

| PR | Theme | Findings | Notes |
|---|---|---|---|
| 1 | Licence and release hygiene | 1, 8, 2, 3, 18, 19, 20, 31, 5, 28, 41 | MIT LICENSE, THIRD-PARTY-NOTICES (GPL-3 text, source URLs) shipped via extraResources, SHA-256 pin for headsetcontrol, SECURITY.md, dependabot, workflow permissions and persist-credentials, release-notes baseline and newline fix, README build steps, design scripts use relative roots, screenshots script sets guideSeen and a temp profile |
| 2 | .NET 10 retarget | 4 | audioctl, release.yml, electron-builder, bundle check. Rebuild and e2e |
| 3 | Daemon bugs | 10, 15, 16, 43, 25, 32, 9, 30, 29 | reapply rename loop, releaseIfGone, volumeLocked race, dedupe twins, log rotation, failed-switch badge, portable autostart, uninstall Run key, delete isAutostartEnabled. Each gets a unit test |
| 4 | Renderer bugs | 11, 21, 26, 38, 39, 40, 42, 44, 45, 23 | EQ labels, focus ring, drag reorder, caption buttons under the guide, guide overflow/focus/dismiss/inline flash, guide copy |
| 5 | EQ cleanup | 24, 14, 12, 13, 22 | reverb at 88.2/96/192 kHz, one EQ profile contract and band table, stale comments, one retry loop |
| 6 | Installer pages | 33, 34, 35 | clipped fine print, stale MB figure, path end hidden |
| 7 | Config ownership and tests | 6, 7, 17, 36, 37 | One owner for config, tests for Audioctl parse, Poller, reapply, split Poller.evaluateOnce. Arch item: written design in the PR description first |
| 8 | Renderer hardening | 27 | CSP, window-open and navigation deny. Sandbox stays off (ESM preload) |

Risks: PR 2 changes the shipped runtime, PR 7 touches the core loop. Both get the full e2e run plus a hands-on install.
Order: 1, 3, 4, 5, 6, 8, 2, 7. Releases are published by every merge to main (auto patch bump).
