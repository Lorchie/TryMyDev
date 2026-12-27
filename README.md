<div align="center">

<img src="resources/icon.png" width="96" alt="TryMyDev logo">

# TryMyDev

**Paste a branch. Get the app.**

Hand TryMyDev to your testers. They paste a branch, a fork or a pull request; TryMyDev fetches
the sources, builds them and starts the application — a desktop app, a web app or a Python app.<br>
No Node, no Git, no Python, no build tools on their machine — and no CI or installer on yours.

[![Latest release](https://img.shields.io/github/v/release/Lorchie/TryMyDev?label=release&color=6c7bff)](https://github.com/Lorchie/TryMyDev/releases/latest)
![Windows](https://img.shields.io/badge/platform-Windows-3b3f54)
![macOS · Linux preview](https://img.shields.io/badge/macOS%20·%20Linux-preview-8a8fa3)
[![MIT](https://img.shields.io/badge/license-MIT-3b3f54)](LICENSE)

[**Download for Windows**](https://github.com/Lorchie/TryMyDev/releases/latest/download/TryMyDev-Setup.exe) ·
[macOS](https://github.com/Lorchie/TryMyDev/releases/latest/download/TryMyDev-arm64.dmg) ·
[Linux](https://github.com/Lorchie/TryMyDev/releases/latest/download/TryMyDev.AppImage)
<sub>(macOS 13 or later, Apple Silicon. macOS and Linux builds are untested — reports welcome)</sub>

> [!WARNING]
> **The installers are not code-signed yet**, so your system warns you the first time:
> - **Windows** — SmartScreen says *"Windows protected your PC"*: click **More info** → **Run anyway**.
> - **macOS** — the app is blocked as from an unidentified developer: open **System Settings** → **Privacy & Security**,
>   scroll down and click **Open Anyway** (since macOS 15, right-click → *Open* no longer offers it).
> - **Linux** — make the file executable: `chmod +x TryMyDev.AppImage`.
>
> Only download TryMyDev from this repository's [releases](https://github.com/Lorchie/TryMyDev/releases).
>
> TryMyDev tells you when a newer version is out (**Settings** → **Updates**); you download and install it yourself.

<br>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/branches-light.png">
  <img src="docs/images/branches-dark.png" width="820" alt="Excalidraw's page in TryMyDev: master running, a pull request from a fork being installed, another with an update available">
</picture>

</div>

## Who it is for

- **Developers** who want feedback on a branch or a pull request without packaging a build for it — the
  preview deployment for what does not deploy to a URL: desktop apps, apps that need the tester's files or GPU.
- **Testers, designers, product people** who should not have to install a toolchain to try one.
- **AI agents** too: Claude Code, Codex or any MCP client can test a branch and write a report.

Built for Electron desktop apps (MarkText, Beekeeper Studio, Bruno…), web apps on Vite, Next, Astro, Angular and
other dev servers, pnpm and yarn monorepos, and Python apps: Flask, Django, Streamlit, mkdocs — and the heavier
ones, such as local AI tools (ComfyUI, open-webui).
Measured on 104 public repositories TryMyDev had never seen: 90 build and start unattended.

## Try it in a minute

1. Install TryMyDev and open it.
2. Paste `https://github.com/excalidraw/excalidraw`.
3. Read the commands, approve them — Excalidraw opens in its own window.

## For developers: make it start every time

Without a manifest TryMyDev guesses, and a guess can be wrong. With a `trymydev.json` at the root of your
repository, nothing is guessed — for every tester and every branch:

1. In TryMyDev, add your project as a local folder (paste its path) and start it.
2. If it did not start as it should, open **How it runs**, fix the commands, start again.
3. **Save as trymydev.json…**, put the file at your repository's root and commit it.

Then send your testers a branch or pull request link. The saved file names its schema, so your editor completes
and checks it; [the manifest](#the-manifest) describes every field.

Add [the GitHub Action](docs/github-action.md) and every pull request gets a **Try in TryMyDev** link: one click
opens TryMyDev with the pull request in its Add box — nothing runs before the tester reads the commands and approves.

## How it works

```
https://github.com/owner/project/tree/feat/my-branch      a branch
https://github.com/someone/project/pull/42                a pull request, fork included
owner/project@my-branch                                   the short form
C:\Users\me\code\project                                  a local clone, as it is (uncommitted changes included)
```

1. **Paste** a branch, a fork, a pull request or a local clone.
2. **Review** — TryMyDev shows every command the project will run, and waits for your yes.
3. **Run** — runtimes, install, build, start. A branch that has not moved starts at once next time.

- **Nothing to install**: Node, Python, uv, a JDK, the Android SDK and Flutter are downloaded once, verified, and shared.
- **Built once**: cached by commit; identical lockfiles share one `node_modules` or Python environment.
- **The pull request beside the app**: its description on the branch and in the tools button over the
  tested app, with its checklist to tick as you test — the ticks go into the bug report.
- **Mobile too** (experimental): Android apps on a phone or the built-in emulator, Expo projects through Expo Go.

## Nothing runs unseen

<div align="center">
<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/approval-light.png">
  <img src="docs/images/approval-dark.png" width="720" alt="The approval dialog for a fork of Bruno: its commands, the line that changed, what the fork changes at install, and the osv.dev check">
</picture>
</div>

- Every command is shown before it runs, and again when it changes.
- An approval covers one repository: a fork or a stranger's pull request asks again, with what it changes
  in the install files (scripts, dependencies, `.npmrc`, requirements, Gradle).
- Every approval checks the lockfiles against [osv.dev](https://osv.dev) for known malicious packages, and reads
  the install scripts for what malware does (download and run, decode and run, read secrets, send them away,
  obfuscation). Findings are warnings — and finding nothing never means the code is safe.
- Variables named like tokens or passwords are not passed to applications (`TRYMYDEV_PASS_ENV` passes the ones you choose).
- A branch does not open your browser beside its window, add mkcert's root certificate to your system, or
  register itself to start with your computer.
- Web windows are sandboxed, with their own cookies per branch and no camera, microphone or location.

It is no sandbox: approved code runs with your account — review who publishes what you test.

## Reporting a bug

<img src="docs/images/report.png" width="260" align="right" alt="The Report a bug form, with its preview">

Every tested window gets a small tools button. **Report a bug** gathers a screenshot, the last ten minutes of
clicks, console errors, crashes and the log, masks tokens, e-mails and user folders, and saves one `.html` page —
no script inside, with a Markdown copy for an issue. Typed text and password fields are never recorded. A TryMyDev
report is always that single `.html` file: a `.zip` or a program sent as one did not come from TryMyDev.

When a start fails, **Copy report** or **Open an issue** (this repository's "won't start" form, masked report
filled in). Masking is by pattern — read it before posting.

<br clear="right">

## Testing with an AI agent

Claude Code, Codex, Claude Desktop, Cursor, VS Code, Gemini CLI, LM Studio or any MCP client can test a branch as a
person would — Electron, web and Android (taps and typing) alike: open it, read the window, click, type, pick
from lists, hover, go back, give it files, and read console errors, crashes, failed requests and logs. It ends
with a **test report**: an HTML page (verdict, bugs with steps and screenshots, checks, environment) and a
Markdown copy.

When a branch fails to start, the agent can read why and **propose** other commands — shown as *Proposed by your
AI client*, run only once you approve. A repository's `trymydev.json` and your own edits are never replaced.

Experimental: verified with the official MCP SDK client, not yet in every client listed.

1. **Settings** → **Agent access** → switch it on.
2. Click your client: its configuration, with your token, is copied (`~/.codex/config.toml` for Codex).
   Paste it at once — a screenshot or any other copy replaces it.
3. Restart your agent and ask it: *Use TryMyDev to test* followed by a branch or pull request link.
   Clients with prompts also offer `test_branch`.

The agent never approves commands, cannot run script in a page, and cannot hand it your keys, hidden files or
application data. The server only answers on this computer, with the token — **Revoke and make a new token** if it leaks.

## The manifest

TryMyDev looks for `trymydev.json` in the repository, then a manifest pasted when the application is
added, then a built-in profile (Modly, ComfyUI), then detection (npm, pnpm, yarn, Python, Flutter,
Android, React Native, Capacitor, Expo).

```json
{
  "$schema": "https://raw.githubusercontent.com/Lorchie/TryMyDev/main/trymydev.schema.json",
  "name": "My App",
  "repo": "owner/project",
  "runtime": { "node": "22", "python": "3.13" },
  "install": [
    { "run": "npm install" },
    { "run": "pip install torch --extra-index-url https://download.pytorch.org/whl/cu130", "when": { "gpu": "nvidia" } },
    { "run": "pip install -r requirements.txt" }
  ],
  "build": [{ "run": "npm run build" }],
  "start": { "mode": "web", "run": "python main.py --port {port}", "port": 8188 },
  "share": [{ "path": "models" }]
}
```

| Field | What it does |
| --- | --- |
| `start.mode` | `electron`, `web`, `command`, `android`, `expo`; a list of variants picks the first whose `when` matches |
| `start.cwd` | The folder an `electron`, `web` or `command` start runs in, when the application is not at the root |
| `fallbacks` | Other ways, `{ "build": […], "start": {…} }`, tried in order when the one before fails to build or to start; a build already run is not run again |
| `when` | `platform` (`windows`, `macos`, `linux`) and `gpu` (`nvidia`, `amd`, `none`) |
| `share` | Folders shared by every branch of the application (models, caches) |
| `isolate` | Variables redirected per branch |
| `seed` | Files and links placed in the branch's data folder before it starts |
| `folders` | Folders the tester can switch between TryMyDev's own and an installed copy's |
| `cacheKeys` | Files whose hash decides when an environment is rebuilt |
| `{port}` | A free port, so branches run side by side |

Commands run without a shell: no pipes, no `&&`, no expansion.

Without a manifest, TryMyDev reads the project's files, and the requirement files and scripts its README names —
never its commands as written. Guessed wrong? **How it runs** changes the commands (approved again), and
**Save as trymydev.json…** writes the way that last started.

## Limits

- **Platforms**: used daily on Windows; the macOS and Linux builds have not been run yet.
- **Native compilation** (C/C++, node-gyp, Rust): a failure offers **Install build tools** or **Install Rust**, never
  without that click; Microsoft's installer runs only with a valid Microsoft signature.
- **External services** (Postgres, Redis, docker-compose) and **secrets** an application needs are not provided.
- **iOS**: Expo Go only. **bun** is not supported.

## Development

Node 22.15 or later.

```bash
npm install
npm run dev
npm run typecheck
npm test               # unit tests
npm run test:e2e       # builds, then drives the real window
npm run package        # installers
npx electron . --start=owner/project@my-branch   # open one branch directly (TryMyDev.exe --start=… once installed)
```

Work goes to the `dev` branch, then to `main` through a pull request: `main` is what the web page and the
GitHub Action serve. A `v*` tag builds the three installers on GitHub Actions and attaches them to a release.

## License

[MIT](LICENSE)
