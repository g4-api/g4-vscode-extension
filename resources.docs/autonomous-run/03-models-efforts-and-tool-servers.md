# Module 3: Models, efforts, and environment

[⬅ Back to overview](README.md) · [⬅ Module 2](02-configure-a-harness.md)

**Where you are:** Module 3 of 8

⏱️ **About 6 minutes**

A harness can offer a list of **models** and **reasoning efforts** in the run form, and it can carry **environment values** for the agent's process, such as a model provider key. In this module you fill in those lists and see how G4 passes your choices to each agent tool, on this machine and on the G4 Hub.

In this module, you will:

- Offer models and reasoning efforts in the run form
- See the command-line option each tool receives
- Give the agent the environment values it needs
- Read the start line of the console

---

## Step 1: Add models and efforts

Open the harness card in the **Autonomous Runs** section. It has two lists:

| Field | Manifest key | What it does |
| --- | --- | --- |
| **Models** | `models` | The models offered in the run form. The first is the default. Empty means the tool uses its own default |
| **Reasoning Efforts** | `efforts` | The efforts offered in the run form. The first is the default. Empty means the tool uses its own default |

![The Models and Reasoning Efforts lists of a harness card](images/03-models-and-efforts.png)

`TODO(screenshot)`: capture the **Models** and **Reasoning Efforts** lists with two entries each.

Blank entries and repeated entries are dropped, and the order is kept. When a list is empty, the run form shows one choice, **Harness default**.

The efforts you can list are free text. The run form shows these values with friendly names:

| Value | Shown as |
| --- | --- |
| `minimal` | Minimal |
| `low` | Low |
| `medium` | Medium |
| `high` | High |
| `xhigh` | Extra High |
| `max` | Max |
| `ultra` | Ultra |

Any other value is shown as you typed it.

> **📝 Note:** G4 checks your pick at the start. A model or effort that is not in the harness list is refused with `The model "..." is not offered by the harness "..."` or `The effort "..." is not offered by the harness "..."`. When the list is empty, nothing is checked.

---

## Step 2: See how each tool receives your choice

G4 turns your model and effort into command-line options. The prompt is never part of the command line. Every tool reads it from standard input.

| Tool | Always passed | Model | Effort |
| --- | --- | --- | --- |
| Claude Code | `--print --output-format stream-json --verbose --add-dir <run folder>` | `--model <model>` | `--effort <effort>` |
| Codex | `exec --json --skip-git-repo-check -C <run folder> -o <run folder>\final-message.md -` | `-m <model>` | `-c model_reasoning_effort=<effort>` |
| Hermes | `chat --query-file - --format stream-json --yolo --in <run folder>` | `-m <model>` | `--reasoning <effort>` |
| OpenCode | `run --format json --dir <run folder>` | `--model <model>` | `--variant <effort>` |

Your **Extra Arguments** come first, then the arguments in the table. An empty model or effort leaves the option out.

---

## Step 3: Set environment values

Some tools need a value in their environment, for example a model provider key or, for Hermes, the `HERMES_HOME` folder that holds its configuration. In **Environment Variables**, add one row per value, with the name on the left and the value on the right:

```json
{
    "environment": {
        "HERMES_HOME": "<partition-folder>\\hermes-home",
        "OPENROUTER_API_KEY": "<your-provider-key>"
    }
}
```

| Rule | What it means |
| --- | --- |
| Where the values go | They are set for the agent's process only, added to the environment G4 starts it with |
| Both runners | A run on this machine sets them for the local process. A run on the G4 Hub sends them with the run request, and the Hub sets them for its own process |
| Never written down | G4 never logs the values and never writes them into the run folder |
| Names | Blank names are dropped. A value that is not text is left out |

> **⚠️ Warning:** The values are stored in `manifest.json` as you type them. Keep keys out of a manifest you share, or use a launcher that reads the key from its own place.

---

## Step 4: Read the start line

The first lines in the run console tell you that the run started and what the agent started with. For Claude Code it looks like this:

```text
Run 6f1c... started with harness 'claude' on this machine.
Agent ready: 48 tools, 36 skills. Tool servers: g4 connected, g4-uia-recorder failed.
```

Claude Code reports every tool server with its status, so a server that did not connect is plain to see. The run goes on either way: many runs use skills and API calls instead of tool servers. For a tool that does not report its tools, the line reads `Agent ready. This harness does not report its tools.` A Hermes run names its model first, for example `Agent ready: model nvidia/nemotron-3-ultra-550b-a55b. This harness does not report its tools.`

---

## ✔ Check your work

- [ ] The run form offers your models and efforts, and the first of each is selected
- [ ] You can name the command-line option each tool uses for the model and the effort
- [ ] **Environment Variables** holds the values your tool needs, and nothing you do not want stored
- [ ] You know that the values reach the agent's process on this machine and on the Hub, and are never logged

---

**Next up** 👉 [Module 4: Choose recorders and write the brief](04-choose-recorders-and-write-the-brief.md)
