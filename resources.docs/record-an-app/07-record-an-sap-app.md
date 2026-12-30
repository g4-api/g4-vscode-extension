# Module 7: Record an SAP app

[⬅ Back to overview](README.md) · [⬅ Module 6](06-name-your-recorded-steps.md)

**Where you are:** Module 7 of 9

⏱️ **About 8 minutes**

The SAP recorder records an SAP GUI for Windows session through SAP GUI Scripting. The flow it produces replays through the SAP Driver Server. In this module you fill in the SAP card, record a session from the **G4 Recorder** panel, and replay the flow.

In this module, you will:

- Fill in the SAP card: the driver server and the SAP session
- Start the SAP recorder service
- Record a session and read what each action became
- Replay the flow

---

## How the pieces fit

| Program | Where it runs | What it does |
| --- | --- | --- |
| SAP recorder service (`G4.Recorders.Sap`) | The Windows computer with SAP GUI, port 9957 | Listens to SAP GUI and relays what you do |
| G4 Hub | Your computer, port 9944 | Starts and stops the recorder, and turns its events into a flow |
| SAP Driver Server | The Windows computer with SAP GUI, port 5556 | Replays the flow. Recording does not use it |

SAP GUI Scripting must be enabled in SAP GUI and on the SAP system (`sapgui/user_scripting`). Ask your SAP administrator if you are not sure.

> **📝 Note:** An older Hub refuses the card with a message that starts with `Recorder driver must be`. Update the Hub in that case.

---

## Step 1: Fill in the SAP card

A new project already has an SAP card, switched off. Open the Settings Editor, expand **Automation Recorders**, and open the card whose title ends in `SapDriver`.

| Part | Value | What it is |
| --- | --- | --- |
| **Driver** (`driver`) | `SapDriver` | The G4 driver that replays the flow. The Hub also uses it to treat this card as an SAP recorder |
| **Driver Service URL or Path** (`driverBinaries`) | `http://localhost:5556/wd/hub` | The SAP Driver Server the flow replays on |
| **Capabilities** (`sap:options`) | Empty, or the SAP session | Which SAP session the flow replays in. [Configure `manifest.json`](../configure-manifest/07-set-up-recording.md) shows how to pick one |

1. Turn **Enabled** on.
2. Click **Save**.

The **Mode** list stays greyed out: the SAP recorder always records in Standard mode.

By default the recorder uses the SAP Logon that is already open. To start SAP Logon with the recording, or to record one system only, open `manifest.json` and add these values to the SAP entry of `settings.recorderSettings.recorders`:

```json
"sapLogon": {
    "path": "C:\\Program Files\\SAP\\FrontEnd\\SAPGUI\\saplogon.exe",
    "connection": "DEV - Development"
},
"scope": {
    "systemName": "DEV",
    "client": "100"
}
```

---

## Step 2: Start the SAP recorder service

1. Open the folder of the SAP recorder release, or run `start-sap-recorder.cmd` in a sandbox.
2. Run `G4.Recorders.Sap.exe`. It needs no administrator rights.
3. Check that it answers.

   ```bash
   curl http://localhost:9957/api/v4/g4/recorders/sap/ping
   ```

When **Use Sandbox** is on in the panel, Studio starts the service from the sandbox for you. This works on Windows only.

---

## Step 3: Record a session

1. Open SAP Logon and log on, unless the recording starts it for you.
2. Open the **G4 Recorder** panel. The SAP card appears as a row with the driver `SapDriver` and the address `localhost:9957`.
3. Press **Start** and wait until the light of the row turns green.
4. Use SAP.
5. Press **Stop**. Studio opens the recorded workflow.

Each thing SAP GUI reports becomes one action:

| You do | Action in the flow |
| --- | --- |
| Fill in a field | `SendKeys` with the final text |
| Press a button, or select a menu, a tab or a radio button | `InvokeClick` |
| Press Enter or a function key | `SendSapVirtualKey` with the number of the key |
| Use a control such as a grid or a tree | `InvokeSapMethod` or `SetSapProperty` |

SAP GUI reports a typed text when the screen is sent, not while you type. The step appears after you press Enter or a button.

> **⚠️ Pitfall:** The recorder never keeps the text of a password field. The action holds `***` instead. Replace it before you replay, best with a parameter.

Some parts of SAP report nothing, so their steps are missing without an error: maps, SAP charts, the content of an embedded web page or Office document, and Windows file dialogs. Drag and drop is off in SAP GUI while you record. Check the flow after you record such a screen.

---

## Step 4: Replay the flow

1. Start the SAP Driver Server. With a sandbox, run `start-sap-driver-server.cmd`.
2. Log on to the SAP system, and open the screen where the recording began.
3. Run the workflow as usual.

---

## ✔ Check your work

- [ ] The SAP card is enabled and its driver is `SapDriver`
- [ ] The SAP recorder service answers on port 9957
- [ ] You recorded a session, and the workflow opened
- [ ] You replaced `***` in every password action
- [ ] The flow replayed through the SAP Driver Server

---

**Next up** 👉 [Module 8: Record an Android app](08-record-an-android-app.md)
