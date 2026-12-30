# Changelog

All notable user-visible changes to G4 Studio are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 2026.12.50

### Added

- Java Swing applications can be recorded. A new project has a fifth recorder card, `SwingDriver` on port `9959`, which
  is off like the others. It needs a Hub and a sandbox that include the Swing recorder.
- With **Use Sandbox** on, Studio starts the Swing recorder from `bot-utilities\swing-recorder-x64`, on every system.
- A new module of the **Record an App** guide shows how to record a Swing application and replay the flow.

### Fixed

- Module 7 of the **Record an App** guide shows how to record an SAP GUI session and replay the flow. The guide said
  that the Hub refuses SAP recordings, which is no longer true.

## 2026.12.46

### Fixed

- Suspending a recorder in the **G4 Recorder** view no longer empties the **Servers** list. The row stays, its light
  turns amber, and the button changes to Resume. A row that fails to draw now shows a message and no longer hides the
  other rows.

## 2026.12.45

### Added

- Chromium recorder cards in the settings editor have the **Element Frame, Assertions and Waits** fields the UIA cards
  have: the target, the frame, **Offer Assertions**, **Wait Before the Chip**, **Offer Waits** and **Default Wait
  Timeout**. They need a Chromium recorder that draws the frame and the chip. A new project sets them on its Chromium
  recorder.

### Changed

- The recording guides name the chip parts **Assert** and **Wait**, as the recorders now show them.

## 2026.12.44

### Added

- The Workflow editor can disable, duplicate, and copy and paste steps, also between two bots, and has a new right-click
  menu, with a G4 Hub that provides these features. With an older Hub the editor works as before and says once that the Hub does not support copying and
  pasting steps.
- The Workflow editor can show what is inside a template, with a G4 Hub that provides the feature. Click the round
  button on a template step, or press `Enter` on it, to see the template's steps; `Esc` or the path bar over the canvas
  leads back. The view is read-only. A bot with a template step gains `"source": "template"` in that step's
  `sqd:options` block the next time it is saved.

- The Workflow editor shows where a bot ends early, with a G4 Hub that provides the feature. A step that ends the
  flow, such as **Stop Flow**, **Stop Automation** or **Close Browser**, has no line out of it, and the steps after it
  in the same job are dimmed.
- A new example bot, **Stop Automation: Data Rows**, in the Add Example Bots command. It runs once per data row and
  stops every row from the first row that fails its check.

### Fixed

- **Stop** in the Workflow editor stops the whole bot, with a G4 Hub that provides the fix. Before, a bot with more
  than one job could go on after Stop.

## 2026.12.43

### Added

- The Autonomous tab can run the agent on the G4 Hub. A **Run from Hub** switch, off by default and remembered per
  workspace, picks the runner. Both positions use the same harness, model, effort, time limit and prompt from the
  extension settings; on, the form lists the recorders registered on the Hub and offers an optional **Executable on
  the Hub** (empty runs the tool's own command from the Hub's `PATH`; the local executable path is never sent). A Hub
  run streams the agent's steps into the same console, stops through the Hub (waiting up to 60 seconds for the
  flows), and saves the result in a local run folder. A run the Hub refuses shows the Hub's reason and writes nothing.
  The Hub keeps nothing after a run.
- Both runners speak one run contract, mirrored from the Hub's models: the same run request (harness, prompt,
  recorder names, recording settings, time limit), the same events (`run`, `session`, `ready`, `text`, `tool`,
  `error`, `flow`, `result`, and last `completed`), and the same result (status, exit code, final message, errors,
  flows). The run page and the run folder read only the contract, so both runners leave the same shared files:
  `events.jsonl` (the contract events), `run.json`, `final-message.md`, `scenarios.json` and
  `scenarios/NN-<name>/flow.json`. A local run checks its request with the Hub's rules and words, including that the
  harness program exists, before it writes anything.
- A harness of the Autonomous settings takes `environment`: name and text value pairs set for the harness process
  only, on this machine or on the Hub, for example a model provider key or `HERMES_HOME`. The Settings Editor edits
  them under **Environment Variables**. They are never logged.
- Hermes is a harness type of the Autonomous runner (`"type": "hermes"`), next to Claude Code, Codex and OpenCode. G4
  starts it with `chat --query-file - --format stream-json --yolo --in <run folder>`, and with `-m` and `--reasoning`
  for the picked model and effort. Hermes reads its tool servers from its own home (`HERMES_HOME`).

### Changed

- A local autonomous run keeps the recorder helper's ledger in `ledger.json`, and the agent's raw output in
  `harness-output.jsonl`; `events.jsonl` now holds the run's contract events. The helper numbers a scenario folder
  when the scenario first records, so the folders follow the flows of the run result. While a run runs, the
  scenario list shows each stopped recording; when it ends, it shows the scenarios of the run result.
- Recorders of a local run are named by their label and driver, for example `machine-a (UiaDriver)`, as the Hub names
  its recorders.

### Removed

- `requiredToolServers` of a harness, the Settings Editor's **Required Tool Servers** list, and the check that
  stopped a Claude Code run when a listed tool server did not connect. Many runs use skills and API calls instead of
  tool servers. A manifest that still has the field loads without a notice; the agent's start line still lists its
  tool servers with their status.

## 2026.12.42

### Fixed

- The "Recording in the Docker sandbox" notice appears only when the recording session includes the Chromium
  recorder. A Docker sandbox project that recorded only with the desktop, SAP or Android recorder showed it too,
  although no browser runs in the container for such a session.

### Changed

- The recording module of the manifest guide states that only the Chromium recorder runs inside the Docker sandbox.

## 2026.12.41

### Added

- A SAP recorder entry of the project manifest can name SAP start values: `sapLogon` (`path`, `arguments`,
  `connection`), `scope` (`systemName`, `client`, `sessions`) and `setRecordMode`. The extension sends them to the SAP
  recorder through the G4 Hub when a recording starts. An entry without them records as before, with the recorder's
  own settings.

### Changed

- A SAP recording through the G4 Hub now returns a flow. The Hub builds it from what SAP GUI reports, in `standard`
  mode only.

## 2026.11.40

### Added

- The Add Example Bots command adds ready-made example bots, with their companion files, to a `bots.examples`
  folder (f06de7a, 24ff6c0), including a bot that searches with Bing (177e69a).
- A unit test checks that a saved flow keeps the recorder's locator data (`locators`, `locatorStrength`,
  `shadowPath`, `originalLocator` and the drop `target`) when the DOM context is removed.
- The recording docs describe the locator data a saved flow keeps, and how drag and drop is recorded.

### Changed

- New projects no longer leave `InvokeLongClick` and `SwitchActivity` out of Android recordings, because the
  `InvokeLongClick` and `SwitchActivity` plugins replay them. Long-presses and screen changes replay with the G4 Hub
  that maps their arguments.
- The Android and troubleshooting docs describe how a recorded scroll replays: `InvokeScroll` scrolls web pages by
  `--Left`, `--Top` and `--Relative`, but not a native app screen.
- The release pipeline runs the unit tests (`npm run test:unit`) before it packages the extension, and stops when one
  fails.
- The README describes the build and test commands instead of linking to a guide outside the repository.

## Earlier releases

These changes shipped in the releases from 2026.9.24 to 2026.11.39. The commit in parentheses identifies each one.

### Added

- Autonomous run view with storm visuals and lightning animations (6595dc8).
- Recordings now go through a Hub recordings client (0531f96).
- The Settings editor shows recorders that are already running before a recording starts (380986a).
- Popover behavior for the select and toggle-dropdown controls (11d819e).
- Sections can be opened and closed from the keyboard (e628a9f).
- New-Project asks before it overwrites an existing project (8a08d4a).
- Publish asks before it overwrites a changed bot, and publisher tabs are restored (dd14ee7).
- The extension runs fully in untrusted folders instead of a limited Restricted Mode (0dd73a2).
- Backward compatibility for the legacy offset contract when a recorder stops (f78f7f1).

### Changed

- Fonts in the docs and CSS now use the VS Code font variables (130e2cd).
- Secondary buttons use the theme's secondary button colors (1e971bd).
- The G4 Bots Manager view is hidden until it has a provider (1b8c06e).
- Update-Environment, Update-Template and Sync-Cache report their real outcomes (e18eb11).
- Cache sync reports MCP servers and tools it could not use (b06edf6).
- A designer that cannot be loaded from the G4 Hub now explains why (d30273e).
- The Chrome base bot no longer has hard-coded sandbox paths (cda2bc0).
- The "TemplateAction" alias was removed from `template-base.json` (d7de4b6).

### Fixed

- Report loading errors are handled gracefully and Base64 validation is stricter (c64d589).
- An unreadable report shows an error page instead of closing its tab (14b4000).
- Report data is injected safely in the Report Viewer (c1ff7be).
- The Report Viewer plugin tree filter matches plugin names (42f0c7d).
- Only one Settings tab opens after an extension host restart (a491aaa).
- The settings reload prompt stays on screen after a save (c7746b9).
- A stored null repository list becomes `[]` on save (207bd2b, 2f8608e).
- Settings editor saves are kept safe and valid (527bbd8).
- Credentials are masked in designer console messages before they are logged (eb744d5).
- The template upload outcome survives an extension host restart (df908d7).
- Designer runs that have no token use the project token (f5cc8f0).
- Designer edits are written to the bot document (c7a1b79).
- The recorder panel shows the real recording state (6c94b33).
- One SignalR client is kept while the Hub is down, and recorders are probed correctly (47da7b5).
- The G4 Documentations tree is registered once (eed7fac).
- Repository card titles follow the repository name and the script hints are corrected (914f7da).
- Webview errors are logged with their message and stack (a15d79c).
