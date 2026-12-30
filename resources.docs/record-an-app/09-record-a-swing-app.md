# Module 9: Record a Java Swing app

[⬅ Back to overview](README.md) · [⬅ Module 8](08-record-an-android-app.md)

**Where you are:** Module 9 of 9

⏱️ **About 10 minutes**

The Swing recorder records a Java Swing application on Windows, Linux or macOS. The flow it produces replays through the Swing Driver Server. In this module you fill in the Swing card, record a session from the **G4 Recorder** panel, and replay the flow.

In this module, you will:

- Fill in the Swing card: the driver, the driver server endpoint, and the application
- Start the Swing recorder service
- Record a session and read what each action became
- Replay the flow

---

## How the pieces fit

| Program | Where it runs | What it does |
| --- | --- | --- |
| Swing recorder service (`G4.Recorders.Swing`) | Your computer, port 9959 | Starts or joins your application, and relays what you do |
| G4 Hub | Your computer, port 9944 | Starts and stops the recorder, and turns its events into a flow |
| Swing Driver Server | Your computer, port 5557 | Replays the flow. Recording does not use it |

The recorder loads a small agent into your application. The agent sees the real controls, so it needs no screen hooks, and the application can stay in the background.

> **📝 Note:** Recording needs a G4 Hub that knows the Swing recorder. An older Hub refuses the card with a message that starts with `Recorder driver must be`.

---

## Step 1: Fill in the Swing card

A new project already has a Swing card, switched off. Open the Settings Editor, expand **Automation Recorders**, and open the card whose title ends in `SwingDriver`.

| Part | Value | What it is |
| --- | --- | --- |
| **Driver** (`driver`) | `SwingDriver` | The G4 driver that replays the flow. The Hub also uses it to treat this card as a Swing recorder |
| **Driver Service URL or Path** (`driverBinaries`) | `http://localhost:5557` | The Swing Driver Server the flow replays on |
| **Capabilities** (`swing:options`) | The application | What to record, and what to start at replay |

The recorder records **one application at a time**. That is one Java process with all of its windows: dialogs, menus, file choosers, and windows that open later. `swing:options` either starts the application or joins a running one:

| Option | Effect |
| --- | --- |
| `app` | Starts this jar or program |
| `arguments`, `javaPath`, `javaArguments`, `workingDirectory` | How to start it |
| `attach.mainClass` | Joins the running application with this main class or jar |
| `attach.windowTitle` | Joins the running application with this exact window title, on Windows only |
| `attach.processId` | Joins the running application with this process. The number changes with every start, so the flow does not replay later |

1. Turn **Enabled** on.
2. Set `app` to your application, for example `C:\\orders\\orders.jar`. To join a running application, replace `app` with `attach`:

   ```json
   "swing:options": {
       "attach": {
           "mainClass": "com.example.orders.Main"
       }
   }
   ```

3. Click **Save**.

> **💡 Tip:** Some applications have a launcher that starts the real program as a second Java process. Join the process that shows the windows. While the recorder service runs, `http://localhost:9959/api/v4/g4/recorders/swing/recorder/applications` lists the running Java applications.

The **Mode** list stays greyed out: the Swing recorder always records in Standard mode.

---

## Step 2: Start the Swing recorder service

1. Open the folder of the Swing recorder release, or `bot-utilities\swing-recorder-x64` in a sandbox that includes it.
2. Run `G4.Recorders.Swing.exe` on Windows, or `dotnet G4.Recorders.Swing.dll` on Linux and macOS.
3. Check that it answers.

   ```bash
   curl http://localhost:9959/api/v4/g4/recorders/swing/ping
   ```

When **Use Sandbox** is on in the panel, Studio starts the service from the sandbox for you.

---

## Step 3: Record a session

1. Open the **G4 Recorder** panel. The Swing card appears as a row with the driver `SwingDriver` and the address `localhost:9959`.
2. Press **Start**. The recorder starts or joins your application, and the light of the row turns green.
3. Use the application.
4. Press **Stop**. Studio opens the recorded workflow.

Each thing you do becomes one action:

| You do | Action in the flow |
| --- | --- |
| Click a button, list entry, tree node or tab | `InvokeClick` |
| Type into a field | One `SendKeys` with the final text, written when you leave the field |
| Choose from a menu or a context menu | One `SelectSwingMenu` with the whole path |
| Edit a table cell | `SetSwingCell` with the row, the column and the new value |
| Choose files in a file chooser | `SelectSwingFiles` with the paths |
| Move a slider or change a spinner | `SetSwingProperty` with the new value |

The flow ends with `CloseBrowser`. At replay it closes the application only if the flow started it.

> **⚠️ Pitfall:** The recorder never reads the text of a password field. The action holds `***` instead. Replace it before you replay, best with a parameter.

---

## Step 4: Replay the flow

1. Start the Swing Driver Server. With a sandbox, run `start-swing-driver-server.cmd` on Windows or `start-swing-driver-server.sh` on Linux and macOS.
2. Close the application if the flow starts it with `app`. With `attach`, leave it open.
3. Run the workflow as usual.

---

## ✔ Check your work

- [ ] The Swing card is enabled and names your application
- [ ] The Swing recorder service answers on port 9959
- [ ] You recorded a session, and the workflow opened
- [ ] You replaced `***` in every password action
- [ ] The flow replayed through the Swing Driver Server

---

## 🎉 You did it

You can now choose a capture mode, pause and resume, run scripts around a session, record two machines at once, name the steps, and record and replay an Android app and a Swing app. From here:

- Replay a recording and publish it with [Publish a Flow](../g4-learning.md)
- Look up every recorder setting in [Configure `manifest.json`](../g4-learning.md)

Or go **back to** [the overview](README.md).
