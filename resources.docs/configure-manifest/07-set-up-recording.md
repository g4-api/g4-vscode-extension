# Module 7: Set up desktop recording

[⬅ Back to overview](README.md) · [⬅ Module 6](06-control-your-output.md)

⏱️ **About 6 minutes**

The recorder is how G4 **watches a user click around a desktop application** and turns those actions into a workflow it can replay later. `settings.recorderSettings` configures it. Out of the box it defines **five** recorders — a UIA (desktop) recorder on port `9955`, a Chromium (browser) recorder on port `9956`, a SAP recorder on port `9957`, an Android recorder on port `9958`, and a Swing recorder on port `9959`. All five start **switched off**: turn on the ones you record with.

> **Docker sandbox:** only the Chromium recorder runs inside the Docker sandbox. The desktop (UIA), SAP, Swing and
> Android recorders run on a machine or a device outside it, until running them in a container is technically
> possible.

```json
"recorderSettings": {
    "enabled": true,
    "disableChromeNetworkSandbox": false,
    "useSandbox": false,
    "recorders": [ { "...": "UIA on 9955, off" }, { "...": "Chromium on 9956, off" }, { "...": "SAP on 9957, off" }, { "...": "Android on 9958, off" }, { "...": "Swing on 9959, off" } ]
}
```

In this module, you will:

- Turn recording on and understand the recorders list
- Set where each recorder listens and how it captures
- Configure the recorder's driver and human-paced replay
- Run a script before or after a recording

---

## Step 1: `enabled`, `useSandbox`, and the `recorders` list

- **`enabled`** — the master on/off switch for *all* recorders. If `false`, no recording happens no matter what's inside the list.
- **`useSandbox`** — when `true`, G4 **auto-starts the bundled recorder services from your sandbox** for you (this is the manifest form of the **Use Sandbox** toggle in the recorder panel). Set it `false` when you run the recorder service yourself, locally or on another machine.
- **`disableChromeNetworkSandbox`** — when `true`, the Chromium recorder starts Chrome **without its network sandbox** (it adds `--disable-features=NetworkServiceSandbox` to the browser arguments at Start; your manifest is not changed). Leave it `false` unless every page in the recorder's Chrome stays blank; that happens when Chrome cannot read its own folder from its sandbox. This is the manifest form of the **Chrome Network Sandbox Off** toggle in the recorder panel.
- **`recorders`** — an array of recorder definitions. Each entry describes one **machine/target** and has its own `enabled` flag, so you can turn each on or off individually. The defaults are a **UIA**, a **Chromium**, a **SAP**, an **Android** and a **Swing** recorder, each with `enabled: false`. Until you set one to `true`, **Start** in the recorder panel says `No recorder is enabled. Enable a recorder in the G4 settings first.`

**When to use multiple recorders:**

- You record across multiple machines (machine-a is your main desktop, machine-b a secondary VM).
- You want different settings per machine (e.g., longer think time on a slow VM).

---

## Step 2: `mode`, `schema`, `host`, `port`

Where each recorder listens, and how it captures input.

```json
"mode": "standard",
"useOffset": false,
"schema": "http",
"host": "localhost",
"port": "9955"
```

- **`mode`** — the capture strategy. It has three values, and it applies to **UIA recorders only** (other recorders ignore it):
    - `standard` (the default) records element-based actions, such as a click on a located element.
    - `user32` uses Windows native input (physical mouse, keyboard, window messages) and still finds the element with a locator. It is a good, broadly compatible choice for desktop apps.
    - `coordinate` records physical input at **absolute screen positions**. The generated actions have no locator, so use it only when the app exposes no usable elements.
- **`useOffset`** — when `true`, the recorded pointer offset inside the element is added to mouse actions (`--OffsetX` and `--OffsetY`). It applies to `user32` capture only. Default `false`.
- **`schema` / `host` / `port`** — where the recorder service listens. `localhost:9955` is the default UIA recorder; the Chromium recorder uses `9956`.

**When to use it:**

- **Defaults** for single-machine setups.
- **Change `host`** when the recorder runs on a different machine than the engine.
- **`user32` with `useOffset: true`** when clicks must land on the same spot inside the element they were recorded on.
- **`coordinate`** for apps that draw their own surface, where the recorder cannot see elements.

---

## Step 3: `driverParameters` inside a recorder

The driver each recorder uses to *talk to* the target while watching the user. The two default recorders show the two common shapes.

**UIA recorder** (desktop, port `9955`) — uses Windows UI Automation to identify elements by name and role:

```json
"driverParameters": {
    "capabilities": {
        "alwaysMatch": {
            "browserName": "Uia",
            "uia:options": { "label": "machine-a" }
        }
    },
    "driver": "UiaDriver",
    "driverBinaries": "http://localhost:4444/wd/hub",
    "firstMatch": [ {} ]
}
```

**Chromium recorder** (browser, port `9956`) — records a Chrome browser session:

```json
"driverParameters": {
    "capabilities": {
        "alwaysMatch": {
            "browserName": "chrome",
            "goog:chromeOptions": {
                "binary": "C:\\g4-sandbox\\browsers\\chrome\\chrome.exe",
                "args": ["--disable-gpu"]
            }
        }
    },
    "driver": "ChromeDriver",
    "driverBinaries": "http://localhost:4444/wd/hub",
    "firstMatch": [ {} ]
}
```

**Android recorder** (device or emulator, port `9958`) — records an Android app through a recorder app that the recorder service installs over adb. Its driver parameters are the values the flow replays with: `driver` is `AndroidDriver`, `driverBinaries` is the Appium server endpoint, and `capabilities.alwaysMatch` with the `firstMatch` list next to it are the W3C WebDriver new-session capabilities that G4 sends to Appium: `alwaysMatch` for what every session needs, `firstMatch` for alternatives. Every Appium capability carries the `appium:` prefix:

```json
"driverParameters": {
    "capabilities": {
        "alwaysMatch": {
            "platformName": "android",
            "appium:automationName": "UiAutomator2",
            "appium:udid": "",
            "appium:appPackage": "com.example.app",
            "appium:appActivity": ".MainActivity",
            "appium:app": ""
        }
    },
    "driver": "AndroidDriver",
    "driverBinaries": "http://localhost:4723",
    "firstMatch": [ {} ]
}
```

- **`appium:appPackage`** and **`appium:appActivity`** — the app to start when recording begins. With a package and no activity, the app's launcher activity starts. With neither, every app on the device is recorded.
- **`appium:udid`** — the adb serial; leave it empty when one device is connected.
- **`appium:app`** — an APK path on the recorder machine to install first; leave it empty when the app is already installed.
- **`platformName`** and **`appium:automationName`** — `android` and `UiAutomator2`, required by Appium; the recorder ignores them.
- **`driverBinaries`** — the Appium server endpoint the recorded flow replays on, `http://localhost:4723` for Appium 2 and later. The recorder itself does not use Appium.
- Any other Appium capability, such as `appium:noReset`, can go in `alwaysMatch`; the recorder ignores it and Appium applies it at replay.

[Record an App, Module 8](../record-an-app/08-record-an-android-app.md) walks through a whole Android session.

**SAP recorder** (SAP GUI for Windows, port `9957`) — records a SAP GUI session through SAP GUI Scripting. Its driver parameters are the values the flow replays with on the SAP driver server: `driver` is `SapDriver`, `driverBinaries` is the driver server endpoint (it listens on `5556` by default), and `sap:options` picks the SAP GUI session:

```json
"driverParameters": {
    "capabilities": {
        "alwaysMatch": {
            "sap:options": {}
        }
    },
    "driver": "SapDriver",
    "driverBinaries": "http://localhost:5556/wd/hub",
    "firstMatch": [ {} ]
}
```

- **`sap:options`** — empty means the driver server picks the session. To pick one, open `http://localhost:5556/sap/sessions` while you are logged on, and copy its `systemName` and `client` (or its `sessionPath`) into `sap:options`, for example `{ "systemName": "DEV", "client": "100" }`.
- The SAP recorder runs on Windows only. With `useSandbox` on, G4 starts it from `<sandbox>\bot-utilities\sap-recorder-win-x64`; on Linux and macOS it is skipped.

> **📝 Note:** The Hub does not record with a SAP driver yet. If you switch the SAP recorder on and press **Start**, the Hub refuses it with `Recorder driver must be AndroidDriver, ChromeDriver or UiaDriver.` [Record an App, Module 7](../record-an-app/07-record-sap-and-where-flow-generation-stops.md) explains why.

**Swing recorder** (Java Swing on Windows, Linux or macOS, port `9959`) — records one Java application with all of its windows. Its driver parameters are the values the flow replays with on the Swing Driver Server, and `swing:options` names the application:

```json
"driverParameters": {
    "capabilities": {
        "alwaysMatch": {
            "swing:options": {
                "app": "C:\\orders\\orders.jar"
            }
        }
    },
    "driver": "SwingDriver",
    "driverBinaries": "http://localhost:5557",
    "firstMatch": [ {} ]
}
```

[Record an App, Module 9](../record-an-app/09-record-a-swing-app.md) lists the other options and walks through a whole Swing session.

- **`uia:options.label`** — a friendly name for a UIA target (used in reports); change it to something like `accounting-pc`.
- **`goog:chromeOptions.binary`** — the Chrome executable to launch; the sandbox fills this in for you.
- **`driverBinaries`** — the driver service URL or local driver folder. A sandbox-backed UIA recorder uses `<sandbox>\drivers\uia-driver-server`; the UIA driver server often listens on `5555` (`http://localhost:5555/wd/hub`), while a Selenium hub commonly uses `4444`.

> **⚠️ Pitfall:** Double backslashes in Windows paths inside JSON (`C:\\g4-sandbox\\...`) — a single backslash is an escape character and will break the file.

---

## Step 4: `thinkTimeSettings` — the human-pause cap

How G4 records the **pauses between user actions**. This is the most commonly misunderstood setting, so read carefully.

```json
"thinkTimeSettings": {
    "enabled": true,
    "maxThinkTime": 10000,
    "minThinkTime": 3000
}
```

- `maxThinkTime` is a **ceiling**, not a fixed delay. If the user idles longer than this between actions (goes to lunch), G4 clamps the recorded delay down to `maxThinkTime`. A 30-minute break does **not** become a 30-minute wait — it becomes `maxThinkTime`.
- `minThinkTime` is the **floor**. Pauses shorter than this are bumped up to it.
- `enabled: false` means think time isn't recorded at all — replays go as fast as the driver can fire actions.

**When to use it:**

- **`enabled: true`** with a range (like `min 3000` / `max 10000`) when the target app needs human-paced interaction (animations, modal transitions, server round-trips).
- **`enabled: false`** for speed runs where the app handles fast input fine.
- **Set `min == max`** for a **constant** pause between all actions, regardless of how fast or slow the user actually was.

> **⚠️ Pitfall:** Don't confuse `maxThinkTime` with a fixed pause — it's a cap. And setting `min` too low on a slow app produces flaky replays.

---

## Step 5: `preScript` and `postScript` — run a script around a recording

Each recorder can run one script **before** capture starts and one **after** it stops. Use them to open the app you want to record, or to clean up afterwards.

```json
"preScript": {
    "enabled": true,
    "shell": "powershell",
    "script": "Start-Process notepad.exe",
    "addToAutomationFlow": false
},
"postScript": {
    "enabled": false,
    "shell": "powershell",
    "script": "",
    "addToAutomationFlow": false
}
```

- **`enabled`** — turns the script on. Both scripts are off by default.
- **`shell`** — the interpreter: `powershell`, `pwsh` (PowerShell 7), `bash` or `cmd`.
- **`script`** — the inline script text.
- **`addToAutomationFlow`** — when `true`, the script is **also** added to the recorded automation as an `InvokeScript` action: the pre-script as the **first** action, the post-script just **before Close Browser**. It only runs on replay for drivers that support the chosen shell.

How the scripts behave while recording:

- Each script runs once, on the machine that runs VS Code, and is stopped after **30 seconds**.
- A pre-script that exits with a non-zero code, or times out, **aborts that recorder's start**.
- A post-script failure is reported but does **not** block the shutdown of the recorder.

> **⚠️ Pitfall:** A script marked `addToAutomationFlow` cannot contain `}}`, `{{` or a space followed by `--` and a word. Those sequences break the macro that carries the script, so the script is **not added** to the automation, and the Settings Editor shows a notice under the script box. The script still runs while recording.

---

## Step 6: `excludeEvents` — leave actions out of the recorded flow

The recorders report everything they see, and the Hub turns every event into an action. Some of those actions are noise. For example, clicking a form's submit button makes the Chromium recorder report a click **and** a form submission, so the flow gets an `InvokeClick` followed by a `SubmitForm` that no plugin can run.

Each recorder can list the actions VS Code removes from its part of the flow when the recording stops:

```json
"excludeEvents": [
    {
        "name": "SubmitForm"
    }
]
```

- **`name`** — the action as it appears in the flow, which is the rule's `pluginName`. Names are compared without regard to case.
- An exclusion only applies to the jobs this recorder produced. Another recorder keeps the same action unless it lists it too.
- A missing or empty list keeps every action. New projects list `SubmitForm` for the Chromium recorder and nothing for the other recorders. An older project that lists `SwitchActivity` and `InvokeLongClick` for the Android recorder can remove them, because the plugins of the same names now replay them.
- The list is applied by VS Code when you stop a recording, and to the flows of an autonomous run. The recorders and the Hub never see it.

> **⚠️ Pitfall:** Desktop recorders name their actions after the capture mode (for example `InvokeUser32Click` in `user32` mode). Copy the name from a recorded flow rather than from the recorder's event name.

---

## Step 7: `excludeDomContext` — keep the markup snapshot out of the flow

The Chromium recorder sends a snapshot of the markup around the element of each click, typed text, and hover. The Hub copies it into each browser rule as `capabilities.domContext` (Base64 of the HTML) and `capabilities.domContextLength`. AI tools that record through the Hub use it to heal or improve locators.

A flow you record in VS Code usually does not need it, so each recorder has a switch:

```json
"excludeDomContext": true
```

- **`true`**, or no value at all, removes both fields from this recorder's part of the flow when the recording stops. A `capabilities` object left empty is removed too.
- **`false`** keeps the snapshot in the flow, for example when an AI tool reads your saved flows.
- It applies to manual recordings and to autonomous runs. The Hub and the recorder never see the setting.

To change what the snapshot holds, or to stop the recorder from taking it, open the Chromium recorder extension's options page and use its **DOM Context** section.

---

## Step 8: `target`, `frame`, `assertions` and `waits` — the element frame and the assert and wait chip

While you record, the UIA and Chromium recorders draw a frame around the element they target. The UIA recorder draws
it on the desktop, and the Chromium recorder draws it inside the page. When the pointer rests on an
element, a chip appears above it. It names the element and has an **Assert** part and a **Wait** part. Each part opens a small builder.
**Assert** adds an assertion step, which the Hub writes as an `Assert` action in the flow. **Wait** adds a wait
step with a timeout, which the Hub writes as a `WaitFlow` action that holds replay until the condition is met.

```json
"target": "Hover",
"frame": { "enabled": true },
"assertions": { "enabled": true, "waitMilliseconds": 1500 },
"waits": { "enabled": true, "timeoutMilliseconds": 10000 }
```

- **`target`**: `Hover` frames the element under the pointer, `Focused` the element with keyboard focus, and `Both`
  whichever changed last.
- **`frame.enabled`**: draws the frame.
- **`assertions.enabled`**: offers the **Assert** part.
- **`assertions.waitMilliseconds`**: how long the pointer rests on an element before the chip appears. Both parts
  share it. The recorder raises a value below `250`.
- **`waits.enabled`**: offers the **Wait** part.
- **`waits.timeoutMilliseconds`**: the timeout the wait builder suggests. Each wait can change it, and there is no
  upper limit, so a wait of 15 minutes or more is fine. The recorder rejects `0` or less.
- VS Code sends the values to the recorder through the Hub when recording starts, for this session only. A key you
  remove is not sent, so the recorder's own `assertions.json` decides it.
- The conditions and operators the builder offers come from the recorder's `assertions.json`, not from the manifest.
  Assertions and waits share them.
- To keep assertions out of a flow, list `Assert` in `excludeEvents`. Do not list `WaitFlow` to drop waits: the
  think-time pauses are `WaitFlow` actions too, so both would go. Turn `waits.enabled` off instead.

> **💡 Tip:** The builder never records its own clicks and keys, and it returns focus to your application when it
> closes.

---

## ✔ Check your work

- [ ] Top-level `enabled` is `true`, and each recorder you record with has `enabled: true` (a new project ships them all off)
- [ ] `useSandbox` is `true` if you want G4 to start the bundled recorders for you
- [ ] Each recorder's `host`/`port` matches where its service listens (`9955` UIA, `9956` Chromium, `9957` SAP, `9958` Android)
- [ ] `thinkTimeSettings` fits the app — a range, a constant (`min == max`), or disabled for speed
- [ ] `mode` is the one you want (`standard`, `user32` or `coordinate`), and `useOffset` is on only for `user32`
- [ ] Any pre- or post-script uses a `shell` your machine has, and exits with `0`
- [ ] The Chromium recorder lists `SubmitForm` in `excludeEvents`, so a submit click records one action
- [ ] `excludeDomContext` is `true` (or missing) unless you want the markup snapshot in your flows
- [ ] The UIA and Chromium recorders' `target`, `frame`, `assertions` and `waits` fit how you add assertions and waits

---

**Next up** 👉 [Module 8: Extend G4 — plugins & MCP](08-extend-g4.md)
