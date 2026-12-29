# Patchbay

[简体中文](README.md) | English

**Patchbay** is an open-source **cross-agent orchestration and full-file inline Diff review desktop workbench** for multi-project developers (Windows x64 first, MIT License).

Instead of rebuilding a full IDE, LSP, or debugger, Patchbay plugs your existing local CLI coding agents—Google Antigravity CLI (`agy`), OpenAI Codex CLI (`codex`), and/or WorkBuddy—into one desktop workbench with multi-project control, hunk-level CodeMirror 6 inline Diff review, Git & SVN views, Token/Context observability, and long-running safeguards.

> **Release Status**: **`v0.4.0` is now released (`2026-12-29`)**, targeting **Windows 10/11 x64**. Prebuilt NSIS installer and Portable executables (with `SHA256SUMS.txt`) are available on [GitHub Releases](https://github.com/weiweimhy/patchbay/releases). See [README.md](README.md) for the full feature breakdown.

## 3-Step Read-Only Quickstart (Only One CLI Needed)

You do **not** need both `agy` and `codex`—having **either one** installed and authenticated locally is enough. Git and SVN (`svn.exe`) are optional.

1. **Prepare one CLI & launch**: Ensure either `agy` (`1.5.21`–`1.6.1+`) or `codex` (`0.172.0`–`0.179.0+`) is signed in and available on `PATH`. Launch Patchbay and confirm readiness in the first-run onboarding wizard (or run **Patchbay Doctor** in Settings anytime for a credential-free check).
2. **Select Read-Only before sending**: Add a project and start a session. The factory default is `approve-edits`; explicitly select `read-only` for your first prompt. Session permissions do not restrict commands you run in the independent terminal.
3. **Run your first prompt & inspect**: Ask a read-only question and inspect the decoupled right workbench (file tree, read-only preview, Git/SVN status, or built-in PowerShell terminal). Switch to **Approval** mode only when you are ready for controlled edits and hunk-level Diff accept/revert.

## Installation, Trusted Sources & Checksums (Windows x64)

- **Official trusted sources only**: Obtain source code or future prebuilt packages strictly from the official GitHub repository and GitHub Releases—never from third-party mirrors:
  - Repository: [https://github.com/weiweimhy/patchbay](https://github.com/weiweimhy/patchbay)
  - Releases: [https://github.com/weiweimhy/patchbay/releases](https://github.com/weiweimhy/patchbay/releases)
- **Windows x64 packages (`v0.4.0`)**:
  - **NSIS installer**: `Patchbay-0.4.0-win-x64-setup.exe` (custom install path; uninstall preserves `%APPDATA%\patchbay\` history and usage ledger by default)
  - **Portable build**: `Patchbay-0.4.0-win-x64-portable.exe` (data also stays isolated in `%APPDATA%\patchbay\`)
- **Dual-package SHA-256 verification**: Verify your downloaded NSIS and/or Portable binary against the official `SHA256SUMS.txt` before running:

```powershell
# Verify NSIS installer and/or Portable executable (pass only the file you downloaded if you grabbed one)
Get-FileHash -Algorithm SHA256 .\Patchbay-0.4.0-win-x64-setup.exe, .\Patchbay-0.4.0-win-x64-portable.exe
Get-Content .\SHA256SUMS.txt
```

- **Unsigned Binary Risk & Windows SmartScreen**:
  - Current open-source builds (`v0.4.0`) do **not** carry a commercial code-signing certificate. Windows **SmartScreen** or endpoint security tools may warn or block unsigned executables because publisher identity cannot be verified via an OS trust chain.
  - **Do not blindly bypass OS security warnings.** Verify official GitHub Releases provenance and `SHA256SUMS.txt`, or—if your security policy does not allow unsigned binaries—audit the repository and build locally from source.

## Build & Run from Source (Windows x64)

Use **Node.js 24** and npm as in CI. Windows packaging and release tests require PowerShell 7.2+ (`pwsh`).

```powershell
# 1. Install dependencies
npm ci

# 2. Launch in Electron dev mode
npm run dev

# 3. Typecheck, unit tests, and production build
npm run lint
npm run typecheck
npm run test:run
npm run build

# 4. Package Windows NSIS + Portable builds and generate SHA256SUMS.txt
npm run dist:win
npm run checksums:win:verify
node scripts/smoke-packaged-win.cjs
```

## Data Flow & Privacy

- **Local isolation, zero repository pollution**: Sessions, Diff baselines, cross-agent handoff packs, soft-delete recovery (`trash/`), and the SQLite token ledger (`usage_records`) are stored exclusively under `%APPDATA%\patchbay\`. Patchbay never writes temporary files into your project repositories.
- **No built-in telemetry**: Patchbay does not collect or upload your source code, conversations, or usage data. **Patchbay Doctor** outputs redacted diagnostics without secrets.
- **External traffic**: Prompts and context are sent directly by your local `agy` or `codex` CLI to their respective upstream providers (Google / OpenAI) under your local CLI credentials. By default, the desktop app sends a read-only GitHub Releases API check 15s after launch (24h cooldown; can be disabled in Settings → General → Updates), and manual CLI update checks query npm registry / GitHub Releases API on demand. Optional pinned web plugins in the sandboxed Global Plugin Dock can contact third-party web services. The remote gateway is disabled by default. See [SECURITY.md](SECURITY.md) for full security boundaries and private vulnerability reporting.

## Remote Gateway & Mobile PWA (Beta — Not Recommended Yet)

> **Experimental Warning**: The local remote gateway and mobile PWA companion are marked **Beta**. Real-device mobile pairing, private-tunnel end-to-end testing, and device revocation drills (`M-P4.3b`, `M-P5.2`, `M-P6.2`) have **not yet been verified on physical devices** (see [docs/roadmap/02-人工实机核验清单.md](docs/roadmap/02-人工实机核验清单.md)).
>
> **Enabling this feature is not recommended** for daily or sensitive workflows, and it must never be exposed directly to the public internet.

## Key Capabilities

- **Dual-Engine Native Protocols & Orchestration**: Drives `agy acp` and `codex app-server` / `codex exec --json`, with cross-agent workflow pipelines, bidirectional engine-switch handoff packs, session forking, mid-turn steering, follow-up queues, and crash `resume`.
- **Full-File Inline Diff & Review Comments**: CodeMirror 6 `unifiedMergeView` per-file tabs, Session Baseline vs. VCS `HEAD`/`BASE` switching, hunk/file accept & revert with Undo stack, inline review comments synced across popped-out review windows, and bounded image/SVG Diff.
- **Git & SVN Support**: Unified VCS views with UTF-8 Chinese path handling, `--xml` SVN parsing (custom `svn.exe` path supported), safe Discard with `trash/` backup, Commit Log, History, and Blame.
- **Decoupled 4-Zone Workbench, Worktree & Long-Run Guards**: Cross-project active/pinned board, Git Worktree management & "Fork to Worktree", SQLite FTS5 full-text session search (`Ctrl+Shift+F`), decoupled right workbench (file tree, image/Mermaid/Markdown/CSV read-only preview, Diff, VCS, ConPTY terminal), in-app Canvas screenshot annotation modal, sandboxed Global Plugin Dock, SQLite token analytics & quota warnings, backup/restore, redacted diagnostic ZIP export, GitHub Releases app update checker & CLI compatibility checks, and external IDE deep-links.

## Documentation & License

- Full Chinese guide & feature reference: [README.md](README.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- Security policy: [SECURITY.md](SECURITY.md)
- Contributing guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- Code of conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- License: [MIT License](LICENSE)
