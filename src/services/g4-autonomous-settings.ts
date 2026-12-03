/*
 * Reads the autonomous run settings (`settings.autonomousSettings`) from the project manifest.
 *
 * RESOURCES:
 * Partition launchers: E:\ai-agents-sandbox\partitions\<name>\start-<harness>.cmd
 */
import * as path from 'node:path';

import { HARNESS_TYPES } from './g4-harness-run-contract';

import type { HarnessType } from './g4-harness-run-contract';
import type { RecorderOptions } from './g4-recording-service';

// Folder, relative to the workspace, that holds one subfolder per autonomous run when the manifest names none.
const DEFAULT_RUNS_FOLDER = 'autonomous-runs';

// The time limit that means "no limit": the agent runs until it ends or the user stops it.
const NO_TIMEOUT_MINUTES = 0;

// The longest time limit, in minutes. Node's timers hold at most 2^31-1 milliseconds (about 24.8 days); a
// longer delay fires at once, which would stop the agent right after it starts.
const MAXIMUM_TIMEOUT_MINUTES = Math.floor((2 ** 31 - 1) / (60 * 1000));

// File extensions of Windows batch launchers. A harness started through one runs inside its sandbox partition.
const LAUNCHER_EXTENSIONS = new Set(['.bat', '.cmd']);

// Driver name shown for a recorder whose manifest entry does not name its driver.
const UNKNOWN_DRIVER_TEXT = 'Recorder';

/**
 * Resolves the autonomous run settings of the project manifest into a checked, typed form.
 *
 * @remarks
 * The manifest is the only home of extension settings, so the harnesses (which agent tool to start, where
 * it lives, and which models and efforts it offers) are read from `settings.autonomousSettings`. A harness
 * whose executable is a `.cmd`/`.bat` partition launcher runs sandboxed (the launcher points the agent's
 * home, config, and temp folders into the partition); any other executable runs on this machine with the
 * user's own login. Entries that cannot run are reported as issues instead of being dropped silently. A field
 * this version no longer reads (such as the removed `requiredToolServers`) is ignored without an issue.
 */
export class G4AutonomousSettings {
    /**
     * Names a recorder for people: its capability label and driver, or the driver alone.
     *
     * @remarks
     * Compute-only. Reads the first `<vendor>:options` object under `capabilities.alwaysMatch` that has a
     * text `label`, so UIA (`uia:options`) and other recorder families are named alike; a recorder whose
     * driver is not named is called "Recorder".
     *
     * @param recorder - The recorder resolved from the manifest.
     * @returns The name, for example `machine-a (UiaDriver)`.
     */
    public static getRecorderName(recorder: RecorderOptions): string {
        // Name the recorder by its driver; a missing or non-text driver gets a generic name.
        const driver = G4AutonomousSettings.convertToText(recorder.driverParameters?.driver) || UNKNOWN_DRIVER_TEXT;
        const alwaysMatch = recorder.driverParameters?.capabilities?.alwaysMatch;
        const isAlwaysMatchObject = alwaysMatch !== null && typeof alwaysMatch === 'object';
        const entries = isAlwaysMatchObject ? Object.entries(alwaysMatch as Record<string, unknown>) : [];

        // Prefer the label the user gave the recorder in its vendor options.
        for (const [key, options] of entries) {
            const label = G4AutonomousSettings.convertToText((options as { label?: unknown } | null)?.label);
            const isVendorOptions = key.endsWith(':options');

            if (isVendorOptions && label.length > 0) {
                return `${label} (${driver})`;
            }
        }

        return driver;
    }

    /**
     * Reads the autonomous run settings from a manifest snapshot.
     *
     * @remarks
     * Compute-only. Missing values get defaults; a harness without a known type, a name, or an executable
     * is left out and described in `issues`, so the page can say why the harness list is shorter than the
     * manifest's. Model and effort lists keep their order and lose blank and repeated entries.
     *
     * @param manifest - The project manifest snapshot.
     * @returns The resolved settings and the issues found.
     */
    public static resolveAutonomousSettings(manifest: any): AutonomousSettings {
        // Read the section defensively; a manifest saved before this feature has none.
        const section = manifest?.settings?.autonomousSettings ?? {};
        const entries: unknown[] = Array.isArray(section.harnesses) ? section.harnesses : [];
        const harnesses: AutonomousHarness[] = [];
        const issues: string[] = [];

        // Resolve each harness; an entry that cannot run becomes an issue, not a harness.
        entries.forEach((entry, index) => {
            const resolution = G4AutonomousSettings.resolveHarness(entry, index);

            if (resolution.issue) {
                issues.push(resolution.issue);
                return;
            }

            harnesses.push(resolution.harness as AutonomousHarness);
        });

        // A repeated harness name would make the page's choice ambiguous, so the later entry is dropped.
        const uniqueHarnesses = harnesses.filter((harness, index) => {
            const isFirstWithName = harnesses.findIndex((other) => other.name === harness.name) === index;

            if (!isFirstWithName) {
                issues.push(`Harness "${harness.name}" is listed more than once; only the first entry is used.`);
            }

            return isFirstWithName;
        });

        // Fall back to the default run folder; a timeout the manifest does not set means no limit.
        const runsFolder = G4AutonomousSettings.convertToText(section.runsFolder) || DEFAULT_RUNS_FOLDER;

        return {
            harnesses: uniqueHarnesses,
            issues,
            runsFolder,
            timeoutMinutes: G4AutonomousSettings.resolveTimeoutMinutes(section.timeoutMinutes)
        };
    }

    /**
     * Resolves a time limit, in minutes, from a manifest or page value.
     *
     * @remarks
     * Compute-only. A missing, empty, zero, or unreadable value means no limit (0), so a run is never stopped
     * by a limit the user did not set. A positive value is kept as written, capped at the longest delay a
     * timer can hold. Text is read as a number, because the page sends what the user typed.
     *
     * @param value - The manifest or page value.
     * @returns The limit in minutes; 0 for no limit.
     */
    public static resolveTimeoutMinutes(value: unknown): number {
        // Only a number, or text holding one, can be a limit; anything else is no limit.
        const isNumberText = typeof value === 'string' && value.trim() !== '';
        const isReadable = typeof value === 'number' || isNumberText;
        const minutes = isReadable ? Number(value) : Number.NaN;
        const isLimit = Number.isFinite(minutes) && minutes > 0;

        if (!isLimit) {
            return NO_TIMEOUT_MINUTES;
        }

        // Cap the limit, so the timer that enforces it cannot overflow and fire at once.
        return Math.min(minutes, MAXIMUM_TIMEOUT_MINUTES);
    }

    /**
     * Tests whether a harness executable is a sandbox partition launcher.
     *
     * @remarks
     * Compute-only. Partition launchers are Windows batch files (`start-claude.cmd` and the like) that
     * load the partition environment before starting the real tool, so the file extension decides.
     *
     * @param executable - The harness executable path or command.
     * @returns True for a `.cmd` or `.bat` launcher.
     */
    public static testSandboxLauncher(executable: string): boolean {
        return LAUNCHER_EXTENSIONS.has(path.extname(executable).toLowerCase());
    }

    /**
     * Narrows a manifest value to trimmed text.
     *
     * @remarks
     * Compute-only. Anything but text becomes an empty string, so an object never reaches a name or a
     * path as '[object Object]'.
     *
     * @param value - The manifest value.
     * @returns The trimmed text, or an empty string.
     */
    private static convertToText(value: unknown): string {
        return typeof value === 'string'
            ? value.trim()
            : '';
    }

    /**
     * Narrows a manifest list to its distinct, non-blank text entries.
     *
     * @remarks
     * Compute-only. Order is kept, so the first model or effort of the list is the page's default.
     *
     * @param value - The manifest list.
     * @returns The cleaned list; empty when the value is not a list.
     */
    private static getTextList(value: unknown): string[] {
        const entries: unknown[] = Array.isArray(value) ? value : [];
        const texts = entries
            .map((entry) => G4AutonomousSettings.convertToText(entry))
            .filter((entry) => entry.length > 0);

        return [...new Set(texts)];
    }

    /**
     * Narrows a manifest object to its text values, for a harness environment.
     *
     * @remarks
     * Compute-only. Names are trimmed and blank names dropped; values are kept as written, since a key or a path
     * can hold meaningful spaces. A value that is not text is left out, so an object never reaches the process
     * environment as '[object Object]'.
     *
     * @param value - The manifest object.
     * @returns The name-to-value map; empty when the value is not an object.
     */
    private static getTextMap(value: unknown): Record<string, string> {
        // Only an object holds environment values.
        const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);

        if (!isObject) {
            return {};
        }

        // Keep each named text value; anything else is left out.
        const entries = Object.entries(value as Record<string, unknown>)
            .map(([name, entryValue]) => [name.trim(), entryValue] as const)
            .filter(([name, entryValue]) => name.length > 0 && typeof entryValue === 'string');

        return Object.fromEntries(entries) as Record<string, string>;
    }

    /**
     * Resolves one manifest harness entry, or explains why it cannot run.
     *
     * @remarks
     * Compute-only. The type and the executable are required; the name defaults to the type and the
     * position, so a minimal entry still shows up in the page.
     *
     * @param entry - The manifest entry.
     * @param index - The entry's position, used in the default name and in issues.
     * @returns The harness, or the issue that kept it out.
     */
    private static resolveHarness(entry: unknown, index: number): HarnessResolution {
        // Only an object can describe a harness.
        const isObject = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
        const position = index + 1;

        if (!isObject) {
            return { issue: `Harness ${position} is not an object and was skipped.` };
        }

        // The type selects the command line and the output reader, so it must be one the extension knows.
        const harness = entry as Record<string, unknown>;
        const type = G4AutonomousSettings.convertToText(harness.type).toLowerCase();

        if (!(HARNESS_TYPES as readonly string[]).includes(type)) {
            return { issue: `Harness ${position} has an unknown type "${type}"; use claude, codex, hermes, or opencode.` };
        }

        // Without an executable there is nothing to start.
        const executable = G4AutonomousSettings.convertToText(harness.executable);
        const name = G4AutonomousSettings.convertToText(harness.name) || `${type} ${position}`;

        if (executable.length === 0) {
            return { issue: `Harness "${name}" has no executable and was skipped.` };
        }

        return {
            harness: {
                arguments: G4AutonomousSettings.getTextList(harness.arguments),
                efforts: G4AutonomousSettings.getTextList(harness.efforts),
                environment: G4AutonomousSettings.getTextMap(harness.environment),
                executable,
                isSandbox: G4AutonomousSettings.testSandboxLauncher(executable),
                models: G4AutonomousSettings.getTextList(harness.models),
                name,
                type: type as AutonomousHarnessType
            }
        };
    }
}

// Compile-time contracts are kept after the executable code: interfaces come before type aliases, and within
// each group a declaration is followed by the contracts it depends on, otherwise the order is A-Z.

/**
 * The autonomous run settings, resolved from `settings.autonomousSettings`.
 */
export interface AutonomousSettings {
    /** The harnesses that can run, in manifest order, with unique names. */
    harnesses: AutonomousHarness[];

    /** Why manifest entries were left out; empty when every entry is usable. */
    issues: string[];

    /** The folder, relative to the workspace (or absolute), that receives one subfolder per run. */
    runsFolder: string;

    /** The longest a run may take, in minutes, before the agent is stopped; 0 means no limit. */
    timeoutMinutes: number;
}

/**
 * The outcome of resolving one manifest harness entry: the harness, or the issue that kept it out.
 */
interface HarnessResolution {
    /** The usable harness; absent when the entry has an issue. */
    harness?: AutonomousHarness;

    /** Why the entry cannot run; absent when it is usable. */
    issue?: string;
}

/**
 * One agent command-line tool the user can start a run with.
 */
export interface AutonomousHarness {
    /** Extra arguments placed before the extension's own, for example a permission mode on a machine run. */
    arguments: string[];

    /** The reasoning efforts offered for this harness; the first is the default, empty means the tool's own. */
    efforts: string[];

    /** Environment values set for the harness process only, for example a model provider key; never logged. */
    environment: Record<string, string>;

    /** The partition launcher (`.cmd`/`.bat`, sandboxed) or the tool executable (this machine). */
    executable: string;

    /** Whether the executable is a partition launcher, so the agent runs inside its sandbox. */
    isSandbox: boolean;

    /** The models offered for this harness; the first is the default, empty means the tool's own. */
    models: string[];

    /** The unique display name, also the value the page sends back. */
    name: string;

    /** Which tool this is; selects the command line and the output reader. */
    type: AutonomousHarnessType;
}

/** The agent command-line tools the extension can drive; the run contract's harness types. */
export type AutonomousHarnessType = HarnessType;
