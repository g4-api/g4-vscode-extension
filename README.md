# G4 Studio – Visual Sequential Workflow for VS Code

**Design, run, and record automations visually — right inside VS Code.**

[![Build, Pack & Release G4™ VSCode Extension](https://github.com/g4-api/g4-vscode-extension/actions/workflows/release-pipeline.yml/badge.svg)](https://github.com/g4-api/g4-vscode-extension/actions/workflows/release-pipeline.yml)

[![VS Marketplace](https://img.shields.io/badge/VS%20Marketplace-Install-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=g4-api.g4-engine-client)
![License](https://img.shields.io/github/license/g4-api/g4-vscode-extension)

---

## Overview

**G4 Studio** turns Visual Studio Code into a full automation and orchestration IDE.

G4 is a plugin-based automation engine that runs controlled workflows across **web browsers, desktop applications, APIs, and internal tools** — and those workflows can be driven by **people, CI/CD schedules, or AI agents**. This extension brings the **[Sequential Workflow Designer](https://github.com/nocode-js/sequential-workflow-designer)** straight into your editor: you build automations by **dragging and dropping** building blocks onto a canvas, connect them, and run them — no code required. When you *do* want code, it's right there too, next to Git, terminals, and your favorite AI assistants.

**What you can automate:** fill in and submit web forms, drive line-of-business desktop apps, call APIs, move data between systems — or record a person clicking through a task once and replay it on demand.

---

## Get Started

### Option 1 — Deploy the G4 sandbox (recommended)

One command installs everything you need — the engine, the tools, browser drivers, and a preconfigured copy of VS Code:

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/g4-api/g4-sandbox/main/install-g4-sandbox.ps1 | iex
```

**Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/g4-api/g4-sandbox/main/install-g4-sandbox.sh | bash
```

### Option 2 — Install the extension only

Already have VS Code and a G4 backend? Install **G4 Studio** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=g4-api.g4-engine-client), or from a packaged `.vsix`:

```bash
code --install-extension g4-engine-client.vsix
```

👉 **New to G4?** The **[Quick Start](resources.docs/quick-start/README.md)** walks you from zero to your first running automation, click by click.

---

## Documentation

Two guided **learning paths** take you from zero to productive — each a self-contained folder of numbered modules:

* 📗 **[Quick Start](resources.docs/quick-start/README.md)** — deploy the sandbox, install the extension, and build and record your first automation, click by click.
* 📘 **[Configure `manifest.json`](resources.docs/configure-manifest/README.md)** — every runtime setting explained: what it does, when to change it, and copy-paste recipes.

### The G4 Documentations view

The **G4 Documentations** view (G4 activity bar) lists, from top to bottom:

1. **Documentation from installed extensions** — one folder per extension that contributes documentation, for example *My Extension › Getting Started*.
2. **Your project's documents** — the Markdown files of the project's `docs` folder (next to or inside the opened folder).
3. **Plugin reference** — one folder per plugin type, read from the connected G4 engine.

Select a document to open it in the Markdown preview. **Fetch latest documents version & refresh documentation** (`Update-Documents`) rebuilds the view; it also rebuilds when the engine connects and when extensions are installed or removed.

#### Contribute documentation from another extension

Any extension can add its Markdown documentation to the view by declaring folders in its own `package.json`:

```json
"contributes": {
    "g4Documentation": [
        { "title": "Getting Started", "path": "resources.docs/getting-started" }
    ]
}
```

* `title` — the folder name shown in the view.
* `path` — a folder inside the extension, relative to its root. Absolute paths and paths that leave the extension (`..`) are ignored.
* Only `.md`, `.markdown`, and `.mdx` files are listed; folders without Markdown are left out. Documents open from their real location, so relative links and images work.
* The extension's display name becomes the parent folder; an invalid or empty entry is skipped.

---

## Key Capabilities

* **Visual [Sequential Workflow Designer](https://github.com/nocode-js/sequential-workflow-designer)** — full drag-and-drop workflow editing on a live canvas inside VS Code, with real-time rendering. No external browser or standalone app.
* **Workspace-native drag & drop** — drag automation files straight from the VS Code Explorer onto the canvas; workflows stay tightly coupled to your project files.
* **Record and replay** — capture a user clicking through a desktop or browser session and turn it into a workflow you can run again.
* **Native VS Code integration** — Command Palette commands, a dedicated Activity Bar tools panel, and a status-bar indicator for the live G4 connection.
* **Extensible & AI-ready** — works alongside Copilot and other AI extensions, and turns **MCP servers' tools into G4 plugins** automatically.

---

## Why VS Code

By running inside VS Code, G4 Studio inherits an ecosystem you already trust:

* AI assistance — Copilot, Chat, and custom AI extensions
* Git and source control
* CI/CD tooling, terminals, and debuggers
* Familiar shortcuts, theming, and layouts

G4 doesn't replace your editor — it **turns it into an automation IDE**.

---

## How It Works

The workflow canvas is powered by the **[Sequential Workflow Designer](https://github.com/nocode-js/sequential-workflow-designer)** and embedded in VS Code using native webview APIs. The extension talks to the G4 engine over HTTP:

* **Tree providers** surface G4 assets from your workspace.
* **Webview views** host the workflow editor (the **Engine Client** view) and the recorder UI.
* **Commands** manage project creation, workflow loading, and execution.
* **Status-bar integration** reflects the live engine connection.

The result is performance, stability, and a first-class VS Code experience.

---

## Project Structure

Running **G4: Create a New G4 Project** scaffolds the layout below and opens the **`src/`** folder as your workspace:

```none
<project-root>/
├── build/                              # empty; for build outputs
├── docs/
│   ├── G4 Learning Paths.md            # index of the learning paths below
│   ├── command-reference.md            # reference documents the index links to
│   ├── recipes.md
│   ├── settings-editor-reference.md
│   ├── troubleshooting.md
│   ├── Autonomous Exploratory Run/     # one folder per bundled learning path, named as the index names it
│   ├── Configure manifest.json/
│   ├── Environments and Parameters/
│   ├── Plugins, Externals, and MCP/
│   ├── Publish a Flow/
│   ├── Publish a Template/
│   ├── Quick Start/
│   ├── Record an App/
│   └── Work in the Workflow Editor/
├── scripts/                            # empty; for custom scripts
└── src/                                # opened as the VS Code workspace
    ├── .agents/                        # empty; created for AI agent files
    ├── .claude/                        # empty; created for Claude settings
    ├── .github/                        # empty; created for GitHub files
    ├── .vscode/
    │   └── mcp.json                    # MCP endpoint for Copilot / AI tools
    ├── base.bots/
    │   ├── chrome-automation-base.json
    │   └── uia-automation-base.json
    ├── base.templates/
    │   └── template-base.json
    ├── bots/                           # empty; your automations
    ├── environments/                   # empty; environment files
    ├── resources/                      # empty
    ├── templates/                      # empty; your templates
    └── manifest.json                   # project runtime configuration
```

The `docs/` folders are copied from the learning paths bundled with the extension, so new bundled paths appear there too. The Markdown pages that sit beside the paths in the extension's documentation folder are copied as well. If the project folder already has a `src/manifest.json`, the command asks before overwriting the project.

> **📘 Configuration:** `manifest.json` is the project's runtime configuration — connectivity, drivers, run behavior, recorders, and more. See the [Configure `manifest.json`](resources.docs/configure-manifest/README.md) learning path for every setting.

---

## Requirements

* **Visual Studio Code** `^1.105.0`
* A compatible **G4 Engine backend** — local (via the sandbox) or remote
* Node.js — only for extension development/build

## Contributing and builds

Build and test with Node.js from the repository root:

```powershell
npm install
npm run test:unit
npm run compile
```

`npm run test:unit` compiles the tests under `src/test/unit` and runs them with mocha in plain Node, with a stand-in
for the `vscode` module. The release pipeline runs them before it packages the extension and stops when one fails.
Changes are listed in the [changelog](docs/CHANGELOG.md).
