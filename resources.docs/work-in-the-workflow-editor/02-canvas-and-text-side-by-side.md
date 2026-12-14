# Module 2: Canvas and text side by side

[⬅ Back to overview](README.md) · [⬅ Module 1](01-open-a-bot-three-ways.md) · [Module 3 ➡](03-the-toolbox-and-its-filter.md)

**Where you are:** Module 2 of 6

⏱️ **About 7 minutes**

A `.g4` or `.g4bot` bot opened on the canvas shares one document with every text tab of the same file. In this module you see that for yourself: you edit on the canvas, watch the text change, edit the text, watch the canvas change, and then undo.

In this module, you will:

- Put the canvas and the text of one bot next to each other
- Watch an edit travel in both directions
- Undo and redo a canvas edit
- Save, and know what the saved file looks like
- Know what happens when Git changes the file
- Copy, paste and disable steps

---

## How the two stay in step

The canvas does not keep its own copy of a `.g4` or `.g4bot` bot. Each canvas edit is written into the open document, the same document a text tab shows. Any change to the document that did not come from the canvas, such as typing in a text tab, **Undo**, or Git, is loaded back into the canvas.

| You do this | What happens |
| --- | --- |
| Drag a step or change a field on the canvas | About 0.3 seconds after you stop, the whole document is rewritten. The tab shows the unsaved-changes dot |
| Type in a text tab of the same file | The canvas redraws from the new text |
| Press `Ctrl+Z` | The last canvas edit is undone. The canvas redraws from the document |
| Press `Ctrl+S` | The document is saved to the file |
| Git changes the file, for example a checkout or a pull | The canvas redraws from the new file |

This is the behavior of ways 2 and 3 from module 1. A `.json` bot opened with **Open in Workflow Editor** does not work this way (module 1).

---

## Step 1: Put the canvas and the text side by side

1. Double-click a `.g4` bot under `bots`. It opens on the canvas.
2. Right-click the same file in the Explorer and click **Open as JSON**. A text tab opens.
3. Drag the text tab to the right half of the editor area, until VS Code shows a drop zone, then let go.

   ![The canvas on the left and the JSON text on the right](images/02-side-by-side.png)

   `TODO(screenshot)`: capture the canvas and the JSON text of the same bot next to each other.

---

## Step 2: Edit on the canvas

1. On the canvas, click a step and change its **Display Name**.
2. Wait a moment.
3. Look at the text on the right.

The new name is in the text, and both tabs show the unsaved-changes dot. You did not save anything yet.

---

## Step 3: Edit the text

1. In the text, change the same name to something else.
2. Look at the canvas.

The step on the canvas shows the new name.

> **⚠️ Warning:** While the text is not valid JSON, the canvas keeps what it last drew. A canvas edit made in that moment replaces the whole text. Fix the text before you touch the canvas.

---

## Step 4: Undo and redo

1. Click the canvas, change a field, and wait a moment.
2. Press `Ctrl+Z`.

The field goes back to its old value, on the canvas and in the text. `Ctrl+Y` (`Cmd+Shift+Z` on a Mac) redoes it.

Each canvas edit is one undo step. Several quick changes in one field, such as typing a word, are sent together after you pause, so they are usually one step.

---

## Step 5: Save

1. Press `Ctrl+S`.

The dots go away and the file on disk holds your edit.

What the saved file looks like:

- The canvas writes JSON with a 4-space indent and the file's own line ending (LF or CRLF).
- A final newline is kept if the file had one.
- Top-level fields the canvas does not draw stay where they are. A field the canvas removes is dropped.
- The first canvas edit rewrites the whole file, so a file formatted another way shows a larger Git diff once.

> **📝 Note:** State that designer plugins keep for a bot, such as a collapsed region, is remembered for each bot file in the workspace, not in the file. They never mark the tab as changed and never appear in Git. A disabled step is different: it is part of the bot and is saved in the file (step 7).

---

## Step 6: Git and other outside changes

Check out another branch, pull, or restore the file in the Source Control view. VS Code reloads the open document, and the canvas redraws from it. If you have unsaved edits when the file changes on disk, VS Code's usual file-conflict rules apply.

---

## Step 7: Copy, paste and disable steps

1. Right-click a step on the canvas and click **Copy**. The step is copied with everything inside it.
2. Right-click another step and click **Paste after**. The copy goes right after that step.
3. Right-click the copy and click **Disable**. The step is dimmed and gets a badge.
4. Right-click it again and click **Enable**.

Good to know:

- `Ctrl+C` and `Ctrl+V` (`Cmd+C` and `Cmd+V` on a Mac) do the same for the selected step.
- A region, such as a job or a loop, also offers **Paste inside**. The copy becomes its first step and the others move
  down. `Ctrl+V` on a selected region does the same.
- **Duplicate**, or `Ctrl+D`, puts a copy right after the step in one go and leaves the clipboard alone.
- In the open menu, use the arrow keys, `Enter` and `Esc` instead of the mouse if you like.
- You can paste into another bot. The copy is on the system clipboard.
- A step that does not belong in a place, such as an action outside a job, is not pasted, and a message says so.
- A disabled region switches off everything inside it.
- A run from the canvas leaves disabled steps out. If every step is disabled, the run does not start.

> **⚠️ Warning:** Runs you start from the canvas and runs of G4 Studio Test Wright leave disabled steps out. A published flow and a scheduled bot read the file and run the disabled steps too.

---

## Step 8: Look inside a template

A step that uses a template has a small round button on its right edge.

1. Click the button. The canvas shows the steps of the template, and a path bar appears over the canvas, such as **Flow › Login**.
2. Click a step to read its settings in the right panel.
3. If one of the steps is a template too, click its button to go one level deeper.
4. Press `Esc` to go up one level, or click **Flow** in the path bar to go back to your bot.

Good to know:

- **Open template** in the right-click menu and `Enter` on the selected step do the same as the button.
- The view is read-only. Nothing inside a template can be added, moved, changed or deleted here.
- **Copy** still works. Copy a step, go back to your bot and paste it there.
- The steps are read from the G4 Hub each time you open the template, so you always see the template as the Hub runs it.
- A template cannot be opened during a run, and a run closes an open template.
- Your bot file never holds the template's steps. The template step only gets a mark, `"source": "template"`, that tells the canvas to show the button.

> **📝 Note:** The first time you save a bot that uses a template after this update, the mark is added to each template step. Expect a small change in the text and in Git.

---

## Step 9: See where a bot ends early

Some steps end the flow: **Stop Flow**, **Stop Automation** and **Close Browser**.

1. Drag **Stop Flow** from the toolbox into a job, between two steps.
2. Look at the step. No line leaves it.
3. Look at the steps after it in the same job. They stand apart from the flow and are dimmed, because the run does not reach them.
4. Look at the next job. It is still connected, because a job can run on its own browser.

Good to know:

- Nothing is blocked. You can still drop, move and paste steps after such a step.
- Inside a loop, the steps after the loop are dimmed too. Inside a condition, they are dimmed only when every branch ends the flow.
- A disabled step does not run, so it does not end the flow.
- **Stop Flow** closes the current browser and skips the steps that use it. A job or a stage with its own browser still runs.
- **Stop Automation** ends everything: all jobs, all stages, all data rows and all browsers the bot opened. **Stop** in the toolbar does the same.

---

## ✔ Check your work

- [ ] You saw a canvas edit appear in the text
- [ ] You saw a text edit appear on the canvas
- [ ] **Undo** reverted a canvas edit
- [ ] You saved with `Ctrl+S` and the dots went away
- [ ] You pasted a copy of a step, then disabled and enabled it
- [ ] You opened a template, and went back to your bot

---

**Next up** 👉 [Module 3: The toolbox and its filter](03-the-toolbox-and-its-filter.md)
