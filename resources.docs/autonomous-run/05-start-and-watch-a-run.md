# Module 5: Start and watch a run

[⬅ Back to overview](README.md) · [⬅ Module 4](04-choose-recorders-and-write-the-brief.md)

**Where you are:** Module 5 of 8

⏱️ **About 8 minutes**

Everything is ready. In this module you start the agent, read the running view, use the console tools, stop a run, and read the result. A run keeps going when you close the tab, so you do not have to watch it.

In this module, you will:

- Start a run
- Read the running view
- Use the console and its tools
- Stop a run, or let it finish
- Read the result view
- Run the agent on the G4 Hub instead of this machine

---

## Step 1: Start the run

1. In the run form, check the recorders, the harness, the model, the effort, and the prompt.
2. Click **Start**.

   ![The run form with Start enabled](images/05-click-start.png)

   `TODO(screenshot)`: capture the completed run form with the **Start** button enabled.

While the extension checks everything and prepares the run folder, **Start** is disabled and the note beside it reads **Starting...** If a check fails, the form comes back with a red notice that says why. See the troubleshooting page for each message.

When the run starts, the dialog switches to the **running view** and the status line reads **The agent is running.** until the agent reports its first step.

---

## Step 2: Read the running view

The running view shows a robot animation, and under it:

| Part | What it shows |
| --- | --- |
| **Status line** | The agent's latest step. Before the first step it shows the run's own message, and before that **Starting the agent...** |
| **Harness**, **Model**, **Reasoning**, **Recorders** | What you picked for this run |
| **Time Limit** | The run's time limit, for example `30 min`, or `None` when the agent runs until it ends |
| **Elapsed** | The time since the run started, as `mm:ss`. Minutes keep counting past 59 |
| **Scenarios** | The scenarios the agent plans, each with its recording state and its result, and a count such as `2 of 3 recorded` |
| **Console** | The agent's steps, one line each |

![The running view with the scenarios and the console](images/05-running-view.png)

`TODO(screenshot)`: capture the running view with at least one scenario and several console lines.

Each scenario shows two badges:

| Badge | Values |
| --- | --- |
| Recording state | `planned`, `recording`, `saved`, `empty`, `failed`, `aborted` |
| Result | `pending`, `passed`, `failed`, `skipped` |

A scenario gets an **Open Flow** button as soon as its flow is saved. The ledger is read every second, so the list follows the agent closely.

---

## Step 3: Use the console

The console shows one line per agent event, with the time it arrived. The line kinds are `ready`, `text`, `tool`, `error`, and `result`. Long lines are cut to 400 characters, and the console keeps the latest 200 lines. The full text is the tooltip of each line.

The buttons in the console header:

| Button | What it does |
| --- | --- |
| **Latest** | Appears when you scroll up. It jumps to the newest line and follows new lines again |
| Wrap | Wraps long lines instead of cutting them |
| Clear | Clears the console. The transcript still keeps every line |
| Copy | Copies the console lines to the clipboard. The status bar says **G4: Autonomous run console copied.** for three seconds |
| Transcript | Opens `events.jsonl`, the agent's raw output, in the editor |

---

## Step 4: Stop the run, or let it end

Click **Stop** to end the agent. G4 ends the agent's whole process tree, because a launcher starts the real tool as a grandchild, and the tool starts its own shells. The **Stop** button reads **Stopping...** Then the run closes like any other run: a recording the agent left open is stopped through the Hub and saved, and that scenario is marked `aborted`.

A run also ends when:

- The agent finishes. The outcome is **completed** when the agent exits with code 0 and its final result is not an error.
- The time limit is reached. The agent is stopped and the outcome is **timed out**. A run has a limit only when one is set in the run dialog; by default there is none.
- The agent fails or cannot start. The outcome is **failed**, and the message gives the reason.
- A required tool server is missing in a Claude Code run. The outcome is **failed**.

> **📝 Note:** Closing the tab does not stop the run. Run the command again to open a tab that shows it. Reloading the VS Code window ends the agent, because the agent belongs to the extension host.

---

## Step 5: Read the result view

When the run ends, the dialog shows the **result view**:

![The result view with the outcome and the scenario flows](images/05-result-view.png)

`TODO(screenshot)`: capture the result view of a completed run with two saved flows.

- A notice with the outcome, for example `The agent finished: 2 of 3 scenario flows saved.`
- The facts: **Harness**, **Model**, **Scenarios**, and **Elapsed**

In a harness-only session (**Record Scenarios** off), both views have no scenario list: the console takes the whole width, the **Recorders** fact reads `None (harness only)`, the result has no **Scenarios** fact, and the outcome reads, for example, `The agent finished.` or `The session was stopped.`
- The scenario list with an **Open Flow** button for each saved flow
- The console, still open
- Buttons: **Open Run Folder**, **Summary** (`final-message.md`), **Brief** (`brief.md`), **Transcript** (`events.jsonl`), and **New Run**

**New Run** goes back to the form with your last choices. Only one run can run at a time.

---

## Step 6: Run on the Hub

The **Run On** field at the top of the form decides where the agent runs. **This machine** starts a harness from your `manifest.json`, as in the steps above. **Hub** asks the G4 Hub to run the agent on the Hub machine. Use it when the screen to record belongs to another machine and you reach that machine only through the Hub.

1. In **Run On**, choose **Hub**. The hint shows the Hub address from your `manifest.json`.
2. Wait until the form reads the Hub's lists. The **Harness** list shows the harnesses configured in the Hub settings (`G4:Harnesses`), and the **Recorder** list shows the recorders registered on the Hub.
3. Pick a **Recorder**, or **None (harness only)** for a session that records nothing.
4. Pick the harness, the model, the effort, and the time limit, and write the prompt.
5. Click **Start**.

The Hub runs the agent and streams its steps back. The console and the running view work as for a run on this machine, and the **Harness** fact reads, for example, `claude (Hub)`. The first console line names the Hub's run, for example `Run run-1 started with harness 'claude'.`, and each recording the agent stops adds a line such as `Recording rec-1 stopped; its flow is kept for the result.`

The Hub checks the request itself. When it refuses, the form comes back with a red notice that says why:

| Hub answer | Notice |
| --- | --- |
| 400 | `The G4 Hub refused the run: ...`, for example when the prompt is empty or the recorder is not registered |
| 404 | `The G4 Hub does not offer this harness: ...` |
| 409 | `The recorder already serves another run: ...` |

**Stop** asks the Hub to stop the run. The Hub ends the agent, stops an open recording, and still sends the result with every flow. When the Hub does not answer the stop, the extension closes the connection, which also stops the run on the Hub, but then no flows come back.

The Hub keeps nothing after a run, so the extension saves the result in a new run folder under your runs folder:

| File | What it holds |
| --- | --- |
| `brief.md` | The prompt as it was sent. The Hub wraps it in its own brief |
| `events.jsonl` | Every event the Hub sent, one JSON line each |
| `scenarios/NN-<recording id>/flow.json` | One flow per recording the agent stopped, in stop order |
| `scenarios.json` | One scenario per recording. An empty recording is listed as `empty` and has no flow |
| `final-message.md` | The agent's final answer, when it gave one |
| `run.json` | The state of the run, the Hub's run id, status, and errors, and the scenario totals |

> **📝 Note:** The token from your `manifest.json` goes to the Hub only for a run with a recorder, inside the recording settings. The agent on the Hub never sees it, and the run folder never holds it.

---

## ✔ Check your work

- [ ] You started a run and saw the running view with its status line
- [ ] The scenario list filled in as the agent planned and recorded
- [ ] You used at least one console button
- [ ] The run ended and the result view shows an outcome and your scenarios
- [ ] You know how to send a run to the Hub, and where its flows are saved

---

**Next up** 👉 [Module 6: The run folder](06-the-run-folder.md)
