/*
 * The shared run contract of the autonomous runners: the run request, the run events, and the run result that the
 * local runner and the Hub runner both speak, the runner interface both implement, and the request check the local
 * runner applies with the Hub's own error texts.
 *
 * RESOURCES:
 * Hub models (the reference, camelCase JSON): g4-services src/G4.Services.Domain.V4/Harnesses/HarnessModels.cs
 * Hub harnesses API: g4-services docs/rest-api/harnesses.md
 */
import * as path from 'node:path';

// The agent command-line tools a run can start, in name order; the Hub lists the same types.
export const HARNESS_TYPES: readonly HarnessType[] = ['claude', 'codex', 'hermes', 'opencode'];

// How a run can end; a status outside this list reads as failed, so it never shows as a success.
const RUN_STATUSES = new Set<string>(['completed', 'failed', 'stopped', 'timedOut']);

/**
 * Checks and reads the shared run contract: the request a runner starts and the result its completed event carries.
 *
 * @remarks
 * Compute-only, so every rule is unit tested without a process or a network. The request check mirrors the Hub's
 * own validation in order and wording (harness type, prompt, recorders named once and registered, the G4
 * authentication of a recording run, the executable), so a local run and a Hub run refuse the same request with the
 * same sentence. The local runner applies it before it starts anything; the Hub applies its own copy.
 */
export class G4HarnessRunContract {
    /**
     * Reads a run result from JSON, narrowing every field.
     *
     * @remarks
     * Compute-only. An unknown status reads as failed, a flow without a recording id is dropped, a missing exit code
     * is null (the Hub sends null for a stopped run), and text fields that are not text become empty.
     *
     * @param value - The `result` of a completed event, as parsed JSON.
     * @returns The result, or undefined when the value is not an object.
     */
    public static convertFromResult(value: unknown): HarnessRunResult | undefined {
        // Only an object can be a result.
        if (!G4HarnessRunContract.testObject(value)) {
            return undefined;
        }

        // Keep the flows that name their recording, in stop order; an empty recording keeps a null flow.
        const fields = value as Record<string, unknown>;
        const flowEntries: unknown[] = Array.isArray(fields.flows) ? fields.flows : [];
        const flows: HarnessFlow[] = flowEntries
            .map((entry) => {
                const flowFields = (entry ?? {}) as Record<string, unknown>;

                return {
                    flow: flowFields.flow ?? null,
                    name: G4HarnessRunContract.convertToText(flowFields.name),
                    note: G4HarnessRunContract.convertToText(flowFields.note),
                    recorder: G4HarnessRunContract.convertToText(flowFields.recorder),
                    recordingId: G4HarnessRunContract.convertToText(flowFields.recordingId),
                    result: G4HarnessRunContract.convertToText(flowFields.result)
                };
            })
            .filter((flow) => flow.recordingId.length > 0);

        // A status the extension does not know is a failure; numbers that are not finite are left out.
        const statusText = G4HarnessRunContract.convertToText(fields.status);
        const status = RUN_STATUSES.has(statusText)
            ? statusText as HarnessRunStatus
            : 'failed';
        const exitCode = G4HarnessRunContract.testFiniteNumber(fields.exitCode)
            ? fields.exitCode as number
            : null;
        const durationMilliseconds = G4HarnessRunContract.testFiniteNumber(fields.durationMilliseconds)
            ? fields.durationMilliseconds as number
            : 0;

        return {
            durationMilliseconds,
            errors: G4HarnessRunContract.getTextList(fields.errors),
            exitCode,
            finalMessage: G4HarnessRunContract.convertToText(fields.finalMessage),
            flows,
            harness: G4HarnessRunContract.convertToText(fields.harness),
            runId: G4HarnessRunContract.convertToText(fields.runId),
            status
        };
    }

    /**
     * Resolves the program a harness starts: the given path, or the name (the type's own command when none is given)
     * looked up on the search folders.
     *
     * @remarks
     * Compute-only over the injected file test. Mirrors the Hub: a name with a folder names one file; a bare name is
     * tried in every search folder, in order, as written (when it has an extension or no extensions are given) and
     * with each extension (`claude` finds `claude.cmd`).
     *
     * @param harness - The harness of the request.
     * @param options - The search folders and extensions and the file test.
     * @returns The resolved path, or an empty string when no file is found.
     */
    public static getExecutablePath(harness: HarnessDefinition, options: HarnessExecutableSearchOptions): string {
        // An empty executable runs the type's own command.
        const executable = harness.executable.trim();
        const name = executable.length > 0
            ? executable
            : harness.type;

        // A path with a folder names one file: it exists, or nothing is found.
        const hasFolder = name.includes('/') || name.includes('\\');

        if (hasFolder) {
            return options.testFile(name)
                ? name
                : '';
        }

        // A bare name is tried in each search folder, in order, as written and with each extension.
        const hasExtension = path.extname(name).length > 0;
        const isWrittenNameTried = hasExtension || options.searchExtensions.length === 0;
        const candidates = options.searchFolders.flatMap((folder) => {
            const writtenNames = isWrittenNameTried
                ? [path.join(folder, name)]
                : [];
            const extendedNames = options.searchExtensions.map((extension) => path.join(folder, `${name}${extension}`));

            return [...writtenNames, ...extendedNames];
        });

        return candidates.find((candidate) => options.testFile(candidate)) ?? '';
    }

    /**
     * Explains why a run request cannot start, in the Hub's own words, or returns an empty string when it can.
     *
     * @remarks
     * Compute-only over the injected options. The checks run in the Hub's order: a known harness type, a prompt,
     * every recorder named once (without regard to case) and registered, the G4 authentication of a recording run,
     * and an executable that exists. Blank recorder names are skipped, as the Hub skips them.
     *
     * @param request - The run request.
     * @param options - The registered recorder names and the executable search.
     * @returns The reason, or an empty string.
     */
    public static getRequestIssue(request: HarnessRunRequest, options: HarnessRequestCheckOptions): string {
        // A known type selects the command line and the output reader.
        const type = request.harness?.type ?? '';

        if (!(HARNESS_TYPES as readonly string[]).includes(type)) {
            return `A harness run needs a harness type: ${HARNESS_TYPES.join(', ')}.`;
        }

        // An empty brief gives the agent nothing to do.
        if (request.prompt.trim().length === 0) {
            return 'A harness run needs a prompt.';
        }

        // Every recorder is named once and is one the runner can record with.
        const recorderIssue = G4HarnessRunContract.getRecorderIssue(request.recorders, options.recorderNames);

        if (recorderIssue.length > 0) {
            return recorderIssue;
        }

        // A recording run carries the authentication every recording start needs.
        const isRecording = request.recorders.some((name) => name.trim().length > 0);
        const isAuthenticationMissing = isRecording && (request.recording?.authentication ?? null) === null;

        if (isAuthenticationMissing) {
            return 'A recording run needs recording settings with the G4 authentication.';
        }

        // Last, the program must exist, so the run is refused before anything starts.
        return G4HarnessRunContract.getExecutableIssue(request.harness, options);
    }

    /**
     * Narrows a value to text.
     *
     * @remarks
     * Compute-only. Anything but text becomes an empty string, so an object never reaches a line or a path as
     * '[object Object]'.
     *
     * @param value - The value.
     * @returns The text, or an empty string.
     */
    private static convertToText(value: unknown): string {
        return typeof value === 'string'
            ? value
            : '';
    }

    /**
     * Explains an executable that cannot be found, worded like the Hub's refusal.
     *
     * @param harness - The harness of the request.
     * @param options - The executable search.
     * @returns The reason, or an empty string when the program exists.
     */
    private static getExecutableIssue(harness: HarnessDefinition, options: HarnessExecutableSearchOptions): string {
        // A program that is found has nothing to explain.
        if (G4HarnessRunContract.getExecutablePath(harness, options).length > 0) {
            return '';
        }

        // Name what was looked for: the path itself, or the name on the search path.
        const executable = harness.executable.trim();
        const name = executable.length > 0
            ? executable
            : harness.type;
        const hasFolder = name.includes('/') || name.includes('\\');

        return hasFolder
            ? `The harness executable '${name}' was not found on ${options.placeText}.`
            : `The harness executable '${name}' was not found on the PATH of ${options.placeText}; set the executable path in the harness settings.`;
    }

    /**
     * Explains the first recorder of a request that is named twice or not registered.
     *
     * @param requestedNames - The recorder names of the request.
     * @param recorderNames - The registered recorder names.
     * @returns The reason, or an empty string when every recorder can be used.
     */
    private static getRecorderIssue(requestedNames: string[], recorderNames: string[]): string {
        const seenNames: string[] = [];

        // Walk the names in request order, so the first problem is the one reported, as on the Hub.
        for (const name of requestedNames.filter((requestedName) => requestedName.trim().length > 0)) {
            const lowerName = name.toLowerCase();
            const isRepeated = seenNames.includes(lowerName);
            const isRegistered = recorderNames.some((recorderName) => recorderName.toLowerCase() === lowerName);

            if (isRepeated) {
                return `Recorder '${name}' is named more than once.`;
            }

            if (!isRegistered) {
                return `Recorder '${name}' is not registered.`;
            }

            seenNames.push(lowerName);
        }

        return '';
    }

    /**
     * Narrows a list to its non-blank text entries, in order.
     *
     * @param value - The list.
     * @returns The text entries; empty when the value is not a list.
     */
    private static getTextList(value: unknown): string[] {
        const entries: unknown[] = Array.isArray(value) ? value : [];

        return entries
            .map((entry) => G4HarnessRunContract.convertToText(entry).trim())
            .filter((entry) => entry.length > 0);
    }

    /**
     * Tests whether a value is a finite number.
     *
     * @param value - The value.
     * @returns True for a finite number.
     */
    private static testFiniteNumber(value: unknown): boolean {
        return typeof value === 'number' && Number.isFinite(value);
    }

    /**
     * Tests whether a value is a plain JSON object (not null and not a list).
     *
     * @param value - The value.
     * @returns True for an object.
     */
    private static testObject(value: unknown): boolean {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }
}

// Compile-time contracts are kept after the executable code: interfaces come before type aliases, and within
// each group a declaration is followed by the contracts it depends on, otherwise the order is A-Z.

/**
 * The inputs of {@link G4HarnessRunContract.getRequestIssue}: the executable search and the registered recorders.
 */
export interface HarnessRequestCheckOptions extends HarnessExecutableSearchOptions {
    /** The names of the recorders the runner can record with. */
    recorderNames: string[];
}

/**
 * The inputs of {@link G4HarnessRunContract.getExecutablePath}.
 */
export interface HarnessExecutableSearchOptions {
    /** Where the program is looked for, for the refusal text, for example "this machine". */
    placeText: string;

    /** The extensions a bare name is tried with, in order (PATHEXT on Windows); empty elsewhere. */
    searchExtensions: string[];

    /** The folders a bare name is looked up in, in order (the PATH). */
    searchFolders: string[];

    /** Tests whether a file exists. */
    testFile: (filePath: string) => boolean;
}

/**
 * One runner of autonomous runs: the local runner or the Hub runner.
 *
 * @remarks
 * Both runners take the same request and report through the same events, so the run service, the run page, and
 * the run folder never know which runner ran. A runner runs one run at a time.
 */
export interface HarnessRunner {
    /**
     * Starts a run.
     *
     * @remarks
     * A refused run resolves with the reason and leaves nothing behind: no folder, no events. An accepted run calls
     * `openRunFolder` once, resolves with an empty string, and then reports through `onEvent` until exactly one
     * `completed` event, which carries the result and is always the last event, whatever ends the run.
     *
     * @param options - The request and the run service's callbacks.
     * @returns An empty string when the run started, or why it did not.
     */
    start(options: HarnessRunStartOptions): Promise<string>;

    /**
     * Stops the running run; the run still ends with its `completed` event.
     *
     * @returns A promise that resolves once the stop was sent.
     */
    stop(): Promise<void>;
}

/**
 * The inputs of {@link HarnessRunner.start}.
 */
export interface HarnessRunStartOptions {
    /** Receives each run event, in order; the last one is `completed`. */
    onEvent: (event: HarnessRunEvent) => void;

    /** Creates the run folder and returns its absolute path; the runner calls it once, when the run is accepted. */
    openRunFolder: () => Promise<string>;

    /** The run request. */
    request: HarnessRunRequest;
}

/**
 * Reports one thing that happened during a run.
 *
 * @remarks
 * Mirrors the Hub's `HarnessRunEventModel`.
 */
export interface HarnessRunEvent {
    /** What the event reports. */
    kind: HarnessRunEventKind;

    /** The run result; set only on the `completed` event. */
    result?: HarnessRunResult;

    /** The run id; set on every event. */
    runId: string;

    /** One line of text: the agent's words, the tool call, the error, or the session id. */
    text: string;
}

/**
 * The outcome of a run: how it ended, the agent's final answer, and the recorded flows.
 *
 * @remarks
 * Mirrors the Hub's `HarnessRunResultModel`. The flows are the only copy a Hub run leaves, so the run service saves
 * them into the run folder.
 */
export interface HarnessRunResult {
    /** How long the run took, in milliseconds. */
    durationMilliseconds: number;

    /** The errors the agent and the runner reported, in order. */
    errors: string[];

    /** The harness exit code; null when the process never started or was stopped before it exited. */
    exitCode: number | null;

    /** The agent's final answer; empty when it gave none. */
    finalMessage: string;

    /** The flows of the recordings the agent stopped, in the order it stopped them. */
    flows: HarnessFlow[];

    /** The harness type the run started. */
    harness: string;

    /** The run id. */
    runId: string;

    /** How the run ended. */
    status: HarnessRunStatus;
}

/**
 * One flow the agent recorded during a run.
 *
 * @remarks
 * Mirrors the Hub's `HarnessFlowModel`. The name, result, and note describe the scenario: the local runner fills
 * them from its scenario ledger, and the Hub leaves them empty.
 */
export interface HarnessFlow {
    /** The automation flow that stopping the recording returned; null for a recording that captured nothing. */
    flow: unknown;

    /** The scenario name; empty when the runner does not know it. */
    name: string;

    /** The agent's note on the scenario; empty when the runner does not know it. */
    note: string;

    /** The name of the recorder the recording ran on; empty when the runner does not know it. */
    recorder: string;

    /** The recording id the agent started and stopped. */
    recordingId: string;

    /** The agent's verdict (passed, failed, or skipped); empty when the runner does not know it. */
    result: string;
}

/**
 * Requests one run.
 *
 * @remarks
 * Mirrors the Hub's `HarnessRunRequestModel`: the form builds this request once and sends it to the local runner or
 * to the Hub unchanged.
 */
export interface HarnessRunRequest {
    /** The harness the run starts. */
    harness: HarnessDefinition;

    /** What the user asks the agent to do. */
    prompt: string;

    /** The names of the recorders the agent records with; empty for a session that records nothing. */
    recorders: string[];

    /** The start settings of every recording; required when `recorders` is not empty. */
    recording?: HarnessRecordingSettings;

    /** The longest the run may take, in minutes; 0 means no limit. */
    timeoutMinutes: number;
}

/**
 * Describes the harness a run starts: which tool, which program, and how to start it.
 *
 * @remarks
 * Mirrors the Hub's `HarnessDefinitionModel`. The environment carries credentials such as a model provider key; it is
 * set for the harness process only and is never logged.
 */
export interface HarnessDefinition {
    /** Extra arguments placed before the runner's own, for example a permission mode. */
    arguments: string[];

    /** The reasoning effort; empty for the tool's own default. */
    effort: string;

    /** Environment values set for the harness process, for example a model provider key. */
    environment: Record<string, string>;

    /** The tool executable or a launcher; empty runs the type's own command from the PATH. */
    executable: string;

    /** The model; empty for the tool's own default. */
    model: string;

    /** Which tool this is; selects the command line and the output reader. */
    type: HarnessType;
}

/**
 * The recording settings of a run: the Recordings start body applied to every recording the agent starts.
 *
 * @remarks
 * Models only the field the extension sends; the Hub also takes one optional `recorders` entry with capture options,
 * which the extension does not send.
 */
export interface HarnessRecordingSettings {
    /** The G4 authentication; never logged and never written to the run folder. */
    authentication: unknown;
}

/** What a run event reports; `run`, `flow`, and `completed` are added by the runner, the others come from the agent. */
export type HarnessRunEventKind = 'completed' | 'error' | 'flow' | 'ready' | 'result' | 'run' | 'session' | 'text' | 'tool';

/** How a run ended. */
export type HarnessRunStatus = 'completed' | 'failed' | 'stopped' | 'timedOut';

/** The agent command-line tools a run can start. */
export type HarnessType = 'claude' | 'codex' | 'hermes' | 'opencode';
