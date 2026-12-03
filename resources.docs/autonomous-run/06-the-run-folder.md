# Module 6: The run folder

[⬅ Back to overview](README.md) · [⬅ Module 5](05-start-and-watch-a-run.md)

**Where you are:** Module 6 of 8

⏱️ **About 5 minutes**

Every run writes into its own folder. Knowing what each file is lets you check what the agent was told, read what it did, and find the flows it recorded. This module lists the files both runners share, the working files of a run on this machine, and the shape of the JSON files.

In this module, you will:

- Find the run folder of a run
- Learn what each file holds and who writes it
- Read the scenarios and the run summary

---

## Step 1: Find the run folder

The folder is `<runs folder>\yyyyMMdd-HHmmss`, built from the local time the run started. The runs folder is `autonomous-runs` unless you changed **Runs Folder** in the settings, and it is resolved against the first folder of your workspace. If two runs start in the same second, the second gets a counter, for example `20261108-143005-2`.

To open it, click **Open Run Folder** on the result view. The folder opens in your file manager.

![The result view with the Open Run Folder button](images/06-open-run-folder.png)

`TODO(screenshot)`: capture the result view with the **Open Run Folder** button.

---

## Step 2: Know the files

Both runners leave the same shared files, written from the run's events and its result: `events.jsonl`, `run.json`, `final-message.md`, `scenarios.json`, and one `scenarios/NN-name/flow.json` per kept flow. A run on this machine also keeps its working files next to them.

Here is a finished run folder of a recording run on this machine:

```text
autonomous-runs/
  20261108-143005/
    brief.md
    recording-request.json
    g4-recorder.ps1
    ledger.json
    harness-output.jsonl
    stderr.log
    events.jsonl
    final-message.md
    scenarios.json
    run.json
    scenarios/
      01-create-a-purchase-order/
        flow.json
      02-search-for-an-order/
        flow.json
```

The shared files, from both runners:

| File | When | What it holds |
| --- | --- | --- |
| `events.jsonl` | While the run runs | Every event of the run, one JSON line each: `run`, `session`, `ready`, `text`, `tool`, `error`, `flow`, `result`, and last `completed`, which carries the result. The console is built from it |
| `run.json` | When the run starts, and again when it ends | The state of the run, and at the end the exit code, the result's summary, and the scenario totals |
| `final-message.md` | When the run ends | The agent's final answer, when it gave one |
| `scenarios.json` | When the run ends | One scenario per flow of the result |
| `scenarios/NN-name/flow.json` | When the run ends | The recorded flow of one scenario. A recording that captured nothing gets a scenario but no file |

The working files of a run on this machine:

| File | Written by | What it holds |
| --- | --- | --- |
| `brief.md` | Extension | The full instructions the agent receives. See Module 4 |
| `recording-request.json` | Extension | The Hub address and the recording request: the picked recorders, and this VS Code excluded from recording. It also holds each recorder's excluded events. It never holds your token |
| `g4-recorder.ps1` | Extension | A copy of the recorder helper. See Module 8 |
| `ledger.json` | Extension first, then the helper | The helper's ledger: every scenario the agent planned, updated after every helper call |
| `harness-output.jsonl` | Extension | The raw output of the agent, one line per line it printed |
| `stderr.log` | Extension | The error output of the agent |

A run from the Hub keeps one working file, `brief.md`, which holds the prompt as it was sent; the Hub wraps it in its own brief. A session that records nothing (**Record Scenarios** off) has no request file, helper, ledger, or scenario folders.

The scenario folder name is the flow's number, two digits, then the scenario name in lower case: letters and digits only, other characters folded into single hyphens, at most 40 characters. A name with no letters or digits becomes `scenario`. A flow of a Hub run has no scenario name, so its folder is named after its recording id. The helper names the folders of a run on this machine the same way, numbering a scenario when its first recording starts, so its flows land where the result puts them.

> **📝 Note:** You may see `ledger.json.tmp` for a moment. Both the extension and the helper write the ledger to a temporary file first and then swap it in, so a reader never sees half a file.

---

## Step 3: Read the scenarios

`scenarios.json` has a `version` and a list of scenarios, one per flow of the run result, in the order the agent recorded them. Each scenario has these fields:

| Field | Meaning |
| --- | --- |
| `index` | The scenario number, from 1 |
| `name` | The name the agent gave it, or `Recording <id>` when the runner does not name scenarios (the Hub) |
| `folder` | The scenario folder, relative to the run folder |
| `recording` | `saved` when the flow was kept, `empty` when the recording captured nothing |
| `result` | `passed`, `failed`, `skipped`, or `pending` when the agent gave no verdict |
| `note` | The note the agent gave with its result |
| `flowPath` | The saved flow, relative to the run folder. Empty when none was saved |
| `ruleCount` | The number of actions in the saved flow |
| `recorder` | The recorder the recording ran on. Empty when the runner does not know it, for example a run on this machine with several recorders |
| `recordingId` | The id of the recording |

```json
{
    "scenarios": [
        {
            "flowPath": "scenarios/01-create-a-purchase-order/flow.json",
            "folder": "scenarios/01-create-a-purchase-order",
            "index": 1,
            "name": "Create a purchase order",
            "note": "Order created with one line item.",
            "recorder": "machine-a (UiaDriver)",
            "recording": "saved",
            "recordingId": "0f3c2d7e-5a41-4b8e-9d3a-6b1f7c8e2a10",
            "result": "passed",
            "ruleCount": 14
        }
    ],
    "version": 1
}
```

A scenario the agent only planned, and never recorded, is not in `scenarios.json`. On this machine you still find it, with its verdict, in `ledger.json`, whose fields Module 8 lists.

---

## Step 4: Read the run summary

`run.json` is written once when the run starts, with the state at that moment, and again when it ends. The final file holds the state plus `exitCode`, the `result` summary, and the `scenarios` totals:

```json
{
    "effort": "high",
    "finishedAt": "2026-11-08T12:41:15.002Z",
    "harnessName": "Claude (sandbox)",
    "harnessType": "claude",
    "hubUrl": "",
    "isHub": false,
    "isRecording": true,
    "isSandbox": true,
    "message": "The agent finished: 2 of 3 scenario flows saved.",
    "model": "claude-fable-5-1",
    "outcome": "completed",
    "phase": "finished",
    "recorderNames": [
        "machine-a (UiaDriver)"
    ],
    "runFolder": "autonomous-runs/20261108-143005",
    "runId": "6f1c2a90-3d4e-4b5f-8a6b-7c8d9e0f1a2b",
    "sessionId": "9a1b2c3d-0000-4000-8000-000000000000",
    "startedAt": "2026-11-08T12:30:05.114Z",
    "timeoutMinutes": 0,
    "exitCode": 0,
    "result": {
        "durationMilliseconds": 670000,
        "errors": [],
        "harness": "claude",
        "runId": "6f1c2a90-3d4e-4b5f-8a6b-7c8d9e0f1a2b",
        "status": "completed"
    },
    "scenarios": {
        "failed": 0,
        "passed": 2,
        "saved": 2,
        "total": 3
    }
}
```

In the real file, `runFolder` is the full path. `outcome` and `result.status` are one of `completed`, `failed`, `stopped`, or `timedOut`. A run from the Hub has `isHub` set to `true`, the Hub address in `hubUrl`, and the Hub's run id.

---

## Step 5: Look at the request file

`recording-request.json` shows exactly what the helper sends to the Hub (`request`), and which actions it removes from the saved flows (`recorderEventFilters`). It is shortened here:

```json
{
    "hubUrl": "http://localhost:9944",
    "request": {
        "excludedProcessIds": [
            12040,
            15216
        ],
        "excludedWindowTitles": [
            "Extension Development Host"
        ],
        "recorders": [
            {
                "baseUrl": "http://localhost:9955",
                "driverParameters": {
                    "driver": "UiaDriver"
                },
                "enabled": true,
                "mode": "standard",
                "useOffset": false
            }
        ]
    },
    "recorderEventFilters": [
        {
            "baseUrl": "http://localhost:9955",
            "excludeDomContext": true,
            "excludeEvents": []
        }
    ]
}
```

The process ids belong to this VS Code window, so your own clicks in it never enter a flow. The file also carries the `thinkTimeSettings` of each recorder when your settings define them.

A UIA recorder whose settings name `target`, `frame`, `assertions` or `waits` also gets an `options` object, for
example `"options": { "target": "Hover", "frame": { "enabled": true } }`. The Hub sends it to the recorder, which then
frames the element and offers the assert and wait chip the way your settings say. A recorder without those settings
gets no `options`, and its own `assertions.json` decides.

`recorderEventFilters` copies each recorder's `excludeEvents` and `excludeDomContext` from your settings. It is never sent to the Hub. A missing `excludeDomContext` removes the Hub's markup snapshot from the saved flow, like a manifest without the setting. When a stop removes actions, the helper reports how many, for example `(10 actions, 1 excluded)`.

---

## ✔ Check your work

- [ ] You opened the run folder of a finished run
- [ ] You found `events.jsonl`, `scenarios.json`, `run.json`, and the `scenarios` folder
- [ ] You can tell the shared files of both runners from the working files of a run on this machine
- [ ] `run.json` shows the outcome and the scenario totals

---

**Next up** 👉 [Module 7: Replay and publish a scenario](07-replay-and-publish-a-scenario.md)
