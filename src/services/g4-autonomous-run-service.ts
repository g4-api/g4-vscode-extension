/*
 * Owns the autonomous run shown on the run page: starts it on the runner the user picked (this machine or the G4
 * Hub), follows its contract events, keeps the run state, and writes the run folder's shared files from the run
 * result.
 *
 * RESOURCES:
 * Run contract: g4-harness-run-contract.ts (mirror of the Hub's HarnessModels.cs)
 * Shared run folder files (both runners): events.jsonl, run.json, final-message.md, scenarios.json,
 * scenarios/<nn-name>/flow.json
 */
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

import { Utilities } from '../extensions/utilities';

import { G4AutonomousSettings } from './g4-autonomous-settings';
import { G4BrandingService } from './g4-branding-service';

import type { Logger } from '../logging/logger';

import type { AutonomousAgentEventKind } from './g4-autonomous-harness';
import type {
    HarnessFlow,
    HarnessRunEvent,
    HarnessRunner,
    HarnessRunRequest,
    HarnessRunResult,
    HarnessRunStatus
} from './g4-harness-run-contract';

// How each contract event kind reaches the console; kinds left out (session, completed) carry run data, not a line.
const CONSOLE_KINDS: Record<string, AutonomousAgentEventKind> = {
    error: 'error',
    flow: 'result',
    ready: 'ready',
    result: 'result',
    run: 'ready',
    text: 'text',
    tool: 'tool'
};

// Most recent agent events kept for the page; a reopened tab shows them again.
const EVENT_HISTORY_LIMIT = 200;

// Longest scenario folder name part, so a path stays well under the Windows path limit; the helper uses the same.
const SCENARIO_SLUG_LIMIT = 40;

// Folder name part of a scenario whose name holds nothing a folder name can keep; the helper uses the same.
const DEFAULT_SCENARIO_SLUG = 'scenario';

// Characters a scenario folder name does not keep; each run becomes one hyphen. Linear: one negated class.
const UNSAFE_SLUG_PATTERN = /[^a-z0-9]+/g;

/**
 * Runs one autonomous run at a time, on the local runner or the Hub runner, and reports its progress to listeners
 * (the run page).
 *
 * @remarks
 * Reads only the shared run contract: it hands the runner the request, opens the run folder when the runner accepts
 * the run, keeps every contract event in `events.jsonl`, shows the events as console lines, shows each `flow` event
 * as a stopped recording, and turns the `completed` event's result into the run folder's shared files and the
 * scenario list. Which runner ran never changes the folder layout or the page. State lives in memory and survives a
 * closed tab; reloading the window ends a local agent with the extension host, and closes a Hub run's stream.
 */
export class G4AutonomousRunService {
    /** The latest console lines, oldest first, at most {@link EVENT_HISTORY_LIMIT}. */
    private _events: AutonomousRunEventEntry[] = [];

    /** The run's transcript file (events.jsonl); open from the run folder's creation until the run ends. */
    private _eventsStream: fs.WriteStream | undefined;

    /** Whether the run's completed event arrived; later events are ignored. */
    private _isCompleted = false;

    /** The last error event of the run, used to explain a failed run whose result names no error. */
    private _lastErrorText = '';

    /** Receives every run change; the run page registers while it is open. */
    private readonly _listeners = new Set<(change: AutonomousRunChange) => void>();

    /** Logger for the run's lifecycle; never receives the prompt text, the environment, or the authentication. */
    private readonly _logger: Logger;

    /** The runner of the current or last run. */
    private _runner: HarnessRunner | undefined;

    /** The runners, by where they run. */
    private readonly _runners: Record<AutonomousRunnerName, HarnessRunner>;

    /** The scenarios: one per stopped recording while the run runs, then one per flow of the result. */
    private _scenarios: AutonomousScenario[] = [];

    /** The run's state; `idle` before the first run. */
    private _state: AutonomousRunState = G4AutonomousRunService.newIdleState();

    /** Settles once the finished run's files are written; tests wait on it. */
    private _whenFinished: Promise<void> = Promise.resolve();

    /**
     * Creates the run service.
     *
     * @param options - The logger and the two runners.
     */
    constructor(options: AutonomousRunServiceOptions) {
        this._logger = options.logger;
        this._runners = { hub: options.hubRunner, local: options.localRunner };
    }

    /**
     * Whether a run is being started, running, or stopping.
     */
    public get isRunning(): boolean {
        return ['starting', 'running', 'stopping'].includes(this._state.phase);
    }

    /**
     * Everything the run page needs to show the current or last run.
     */
    public get snapshot(): AutonomousRunSnapshot {
        return {
            events: [...this._events],
            scenarios: [...this._scenarios],
            state: {
                ...this._state,
                recorderNames: [...this._state.recorderNames]
            }
        };
    }

    /**
     * Registers a listener for run changes.
     *
     * @param listener - Receives each change.
     * @returns A function that removes the listener.
     */
    public addListener(listener: (change: AutonomousRunChange) => void): () => void {
        this._listeners.add(listener);

        return () => {
            this._listeners.delete(listener);
        };
    }

    /**
     * Names the console line kind of a contract event.
     *
     * @remarks
     * Compute-only. `run` (the runner started the run) is shown as a start line and `flow` (a recording stopped) as a
     * result line; `session` names the agent's session and `completed` carries the result, so neither is a line.
     *
     * @param kind - The contract event kind.
     * @returns The console kind, or an empty string when the event is not a console line.
     */
    public static convertToConsoleKind(kind: string): AutonomousAgentEventKind | '' {
        return Object.hasOwn(CONSOLE_KINDS, kind)
            ? CONSOLE_KINDS[kind]
            : '';
    }

    /**
     * Turns the flows of a run result into the scenario list of the page and of scenarios.json.
     *
     * @remarks
     * Compute-only. One scenario per flow, in the result's order, each in its own numbered folder named after the
     * scenario, or after the recording id when the runner does not name scenarios (the Hub). A recording that
     * captured nothing gets a scenario without a flow file. A verdict the runner does not know reads `pending`.
     *
     * @param flows - The result's flows.
     * @returns The scenarios.
     */
    public static convertToScenarios(flows: HarnessFlow[]): AutonomousScenario[] {
        return flows.map((flowEntry, position) => {
            // Number the folder by the flow's position and name it so it cannot climb out of the run folder.
            const index = position + 1;
            const folderName = G4AutonomousRunService.getScenarioSlug(flowEntry.name || flowEntry.recordingId);
            const folder = `scenarios/${String(index).padStart(2, '0')}-${folderName}`;
            const isFlowKept = flowEntry.flow !== null;
            const flowPath = isFlowKept
                ? `${folder}/flow.json`
                : '';
            const recording = isFlowKept
                ? 'saved'
                : 'empty';

            return {
                flowPath,
                folder,
                index,
                name: flowEntry.name || `Recording ${flowEntry.recordingId}`,
                note: flowEntry.note,
                recorder: flowEntry.recorder,
                recording,
                recordingId: flowEntry.recordingId,
                result: flowEntry.result || 'pending',
                ruleCount: G4AutonomousRunService.getRuleCount(flowEntry.flow)
            };
        });
    }

    /**
     * Explains the outcome of a run in one sentence for the page and the log.
     *
     * @remarks
     * Compute-only. A recording run counts its saved flows; a session that records nothing says nothing about flows.
     *
     * @param options - The outcome, the failure reason, whether the run records, and the flow counts.
     * @returns The sentence.
     */
    public static getOutcomeMessage(options: OutcomeMessageOptions): string {
        const { isRecording, outcome, reason, savedCount, totalCount } = options;

        // Name the run by what it did, and count the flows of a recording run.
        const totalsText = isRecording
            ? `: ${savedCount} of ${totalCount} scenario flows saved`
            : '';
        const runText = isRecording
            ? 'run'
            : 'session';
        const reasonText = reason.length > 0
            ? reason
            : 'no reason was given';

        switch (outcome) {
            case 'completed':
                return `The agent finished${totalsText}.`;

            case 'stopped':
                return `The ${runText} was stopped${totalsText}.`;

            case 'timedOut':
                return `The ${runText} reached its time limit and was stopped${totalsText}.`;

            default:
                return `The ${runText} failed (${reasonText})${totalsText}.`;
        }
    }

    /**
     * Lists the shared files a finished run writes into its run folder, and the scenarios they make.
     *
     * @remarks
     * Compute-only, so the folder layout is unit tested; both runners get the same layout. One
     * `scenarios/NN-<name>/flow.json` per kept flow (an empty recording gets a scenario but no file), `scenarios.json`
     * with the scenarios, `final-message.md` when the agent answered, and `run.json` last, with the run state, the
     * result's summary, and the scenario totals.
     *
     * @param options - The finished run state and the run result.
     * @returns The files, with paths relative to the run folder, and the scenarios.
     */
    public static getRunFiles(options: RunFilesOptions): AutonomousRunFiles {
        const { result, state } = options;
        const scenarios = G4AutonomousRunService.convertToScenarios(result.flows);

        // Write each kept flow where its scenario points.
        const flowFiles: AutonomousRunFile[] = scenarios
            .map((scenario, position) => ({ flow: result.flows[position].flow, scenario }))
            .filter((entry) => entry.flow !== null)
            .map((entry) => ({
                relativePath: entry.scenario.flowPath,
                text: G4AutonomousRunService.convertToJsonText(entry.flow)
            }));

        // Summarize the result without its flows, and count the scenarios by their verdicts.
        const runSummary = {
            ...state,
            exitCode: result.exitCode,
            result: {
                durationMilliseconds: result.durationMilliseconds,
                errors: result.errors,
                harness: result.harness,
                runId: result.runId,
                status: result.status
            },
            scenarios: {
                failed: scenarios.filter((scenario) => scenario.result === 'failed').length,
                passed: scenarios.filter((scenario) => scenario.result === 'passed').length,
                saved: flowFiles.length,
                total: scenarios.length
            }
        };

        // Keep the answer next to the flows only when the agent gave one.
        const answerFiles: AutonomousRunFile[] = result.finalMessage.length > 0
            ? [{ relativePath: 'final-message.md', text: `${result.finalMessage}\n` }]
            : [];

        return {
            files: [
                ...flowFiles,
                { relativePath: 'scenarios.json', text: G4AutonomousRunService.convertToJsonText({ scenarios, version: 1 }) },
                ...answerFiles,
                { relativePath: 'run.json', text: G4AutonomousRunService.convertToJsonText(runSummary) }
            ],
            scenarios
        };
    }

    /**
     * Creates the run folder: a timestamp under the runs folder, made unique when two runs start in the same second.
     *
     * @param runsFolder - The absolute runs folder.
     * @returns The absolute run folder, created.
     */
    public static async newRunFolder(runsFolder: string): Promise<string> {
        // Name the folder by the local start time, sortable and readable.
        const now = new Date();
        const convertToTwoDigitText = (value: number): string => `${value}`.padStart(2, '0');
        const month = convertToTwoDigitText(now.getMonth() + 1);
        const day = convertToTwoDigitText(now.getDate());
        const hours = convertToTwoDigitText(now.getHours());
        const minutes = convertToTwoDigitText(now.getMinutes());
        const seconds = convertToTwoDigitText(now.getSeconds());
        const date = `${now.getFullYear()}${month}${day}`;
        const time = `${hours}${minutes}${seconds}`;
        const baseName = `${date}-${time}`;

        // Add a counter when the name is taken; mkdir without recursive fails on an existing folder.
        await fsPromises.mkdir(runsFolder, { recursive: true });

        for (let attempt = 1; ; attempt++) {
            const folderName = attempt === 1 ? baseName : `${baseName}-${attempt}`;
            const runFolder = path.join(runsFolder, folderName);

            try {
                await fsPromises.mkdir(runFolder);
                return runFolder;
            } catch (error: unknown) {
                const isTaken = (error as NodeJS.ErrnoException)?.code === 'EEXIST';

                if (!isTaken) {
                    throw error;
                }
            }
        }
    }

    /**
     * Starts a run on the runner the user picked.
     *
     * @remarks
     * Refuses only what this service needs: one run at a time and a runs folder (an open workspace). Everything else
     * is the runner's to refuse, and a refusal leaves nothing behind. Once the runner accepts, the run continues in
     * the background and listeners hear about every change.
     *
     * @param start - The request, the runner, and the page's names for the run.
     * @returns An empty string when the run started, or why it did not.
     */
    public async startRun(start: AutonomousRunStart): Promise<string> {
        const { harnessName, hubUrl, isHub, request, runsFolder } = start;

        // One run at a time across both runners, since both drive a screen; a run needs a folder to go to.
        if (this.isRunning) {
            return 'An autonomous run is already running.';
        }

        if (runsFolder.length === 0) {
            return G4BrandingService.getText('Open a {product} project folder before starting an autonomous run.');
        }

        // Mark the run as starting at once, so a second click cannot start another one.
        const runner = isHub
            ? this._runners.hub
            : this._runners.local;
        const startMessage = isHub
            ? G4BrandingService.getText('Asking the {hub} to start the run.')
            : 'Preparing the run.';

        this.resetRun(runner);
        this.setState({
            ...G4AutonomousRunService.newIdleState(),
            effort: request.harness.effort,
            harnessName,
            harnessType: request.harness.type,
            hubUrl: isHub ? hubUrl : '',
            isHub,
            isRecording: request.recorders.length > 0,
            isSandbox: !isHub && G4AutonomousSettings.testSandboxLauncher(request.harness.executable),
            message: startMessage,
            model: request.harness.model,
            phase: 'starting',
            recorderNames: [...request.recorders],
            startedAt: new Date().toISOString(),
            timeoutMinutes: request.timeoutMinutes
        });

        // Hand the request to the runner; it opens the folder once it accepts, and reports the rest as events.
        const issue = await runner.start({
            onEvent: (event) => this.addEvent(event),
            openRunFolder: () => this.openRunFolder(runsFolder),
            request
        });

        // A refused run goes back to the form with its reason; nothing was written.
        if (issue.length > 0) {
            this._logger.warning(`Autonomous run did not start: ${issue}`);
            this.setState({ ...this._state, message: issue, phase: 'idle' });

            return issue;
        }

        // An accepted run runs, unless it already ended (a local run that failed while it was prepared).
        if (this._state.phase === 'starting') {
            const runningMessage = isHub
                ? G4BrandingService.getText('The agent is running on the {hub}.')
                : 'The agent is running.';

            this.setState({ ...this._state, message: runningMessage, phase: 'running' });
        }

        return '';
    }

    /**
     * Stops the running run; it then ends like any other, with its result saved.
     *
     * @returns A promise that resolves once the runner sent the stop.
     */
    public async stopRun(): Promise<void> {
        // Only a running run can be stopped.
        if (this._state.phase !== 'running') {
            return;
        }

        // Tell the page, then ask the runner of the run.
        const stopMessage = this._state.isHub
            ? G4BrandingService.getText('Stopping the agent on the {hub}.')
            : 'Stopping the agent.';

        this.setState({ ...this._state, message: stopMessage, phase: 'stopping' });
        await this._runner?.stop();
    }

    /**
     * Applies one contract event: keeps it in the transcript, remembers the run data it carries, and shows it.
     *
     * @param event - The event.
     */
    private addEvent(event: HarnessRunEvent): void {
        // Nothing follows the end of a run.
        if (this._isCompleted) {
            return;
        }

        // Keep the event in the transcript, as the contract shapes it.
        this._eventsStream?.write(`${JSON.stringify(event)}\n`);

        // Remember the run id and the first session, which name the run, and the last error, which explains it.
        if (event.kind === 'run' && event.runId.length > 0) {
            this.setState({ ...this._state, runId: event.runId });
        }

        const isFirstSession = event.kind === 'session' && this._state.sessionId.length === 0 && event.text.length > 0;

        if (isFirstSession) {
            this.setState({ ...this._state, sessionId: event.text });
        }

        if (event.kind === 'error') {
            this._lastErrorText = event.text;
        }

        // A stopped recording shows at once; the result names its scenario when the run ends.
        if (event.kind === 'flow') {
            this.addRecordingScenario(event.text);
        }

        // Show the event as a console line when it is one and has text.
        const consoleKind = G4AutonomousRunService.convertToConsoleKind(event.kind);
        const isConsoleLine = consoleKind !== '' && event.text.length > 0;

        if (isConsoleLine) {
            this.addEventEntry(consoleKind, event.text);
        }

        // The completed event ends the run with its result.
        if (event.kind === 'completed') {
            this._isCompleted = true;
            this._whenFinished = this.finishRun(event.result ?? G4AutonomousRunService.newMissingResult(event));
        }
    }

    /**
     * Keeps one console line in the bounded history and tells the listeners.
     *
     * @param kind - What the line reports.
     * @param text - The line text.
     */
    private addEventEntry(kind: AutonomousAgentEventKind, text: string): void {
        // Keep the history bounded, then tell the page.
        const entry: AutonomousRunEventEntry = { kind, text, time: new Date().toISOString() };

        this._events.push(entry);

        if (this._events.length > EVENT_HISTORY_LIMIT) {
            this._events.splice(0, this._events.length - EVENT_HISTORY_LIMIT);
        }

        this.sendChange({ entry, kind: 'event' });
    }

    /**
     * Shows a stopped recording as a scenario while the run runs.
     *
     * @remarks
     * The `flow` event carries only a line of text, so the scenario is numbered and described by it; the result
     * replaces these scenarios with the named ones when the run ends.
     *
     * @param text - The flow event's text.
     */
    private addRecordingScenario(text: string): void {
        // Number the recording after the ones shown, then tell the page.
        const index = this._scenarios.length + 1;

        this._scenarios = [...this._scenarios, {
            flowPath: '',
            folder: '',
            index,
            name: `Recording ${index}`,
            note: text,
            recorder: '',
            recording: 'stopped',
            recordingId: '',
            result: 'pending',
            ruleCount: 0
        }];
        this.sendChange({ kind: 'scenarios', scenarios: [...this._scenarios] });
    }

    /**
     * Writes a value as indented JSON with a closing line break.
     *
     * @param value - The value.
     * @returns The JSON text.
     */
    private static convertToJsonText(value: unknown): string {
        return `${JSON.stringify(value, null, 2)}\n`;
    }

    /**
     * Closes the run: closes the transcript, writes the result into the run folder, and reports the outcome.
     *
     * @param result - The run result the completed event carried.
     */
    private async finishRun(result: HarnessRunResult): Promise<void> {
        // Close the transcript.
        const eventsStream = this._eventsStream;

        this._eventsStream = undefined;

        if (eventsStream) {
            await new Promise((resolve) => eventsStream.end(resolve));
        }

        // Explain the outcome, counting the flows the result kept.
        const outcome = result.status;
        const failureReason = result.errors.at(-1) ?? this._lastErrorText;
        const message = G4AutonomousRunService.getOutcomeMessage({
            isRecording: this._state.isRecording,
            outcome,
            reason: failureReason,
            savedCount: result.flows.filter((flowEntry) => flowEntry.flow !== null).length,
            totalCount: result.flows.length
        });
        const finishedState: AutonomousRunState = {
            ...this._state,
            finishedAt: new Date().toISOString(),
            message,
            outcome,
            phase: 'finished'
        };

        // Save the result, the only copy of a Hub run's flows, then show its scenarios and tell the page.
        await this.writeRunResult(finishedState, result).catch((error: unknown) => {
            this._logger.error(`Autonomous run: saving the run result failed: ${Utilities.resolveErrorMessage(error)}`);
        });

        this._logger.information(`Autonomous run finished (${outcome}): ${message}`);
        this.setState(finishedState);
    }

    /**
     * Counts the actions of a flow: the rules of every job of every stage.
     *
     * @remarks
     * Compute-only. A flow of another shape counts as no actions instead of failing the run's files.
     *
     * @param flow - The flow; null for an empty recording.
     * @returns The number of rules.
     */
    private static getRuleCount(flow: unknown): number {
        // Read the list a field holds; any other value is an empty list.
        const getList = (value: unknown): any[] => (Array.isArray(value) ? value : []);

        // Walk the stages and their jobs, then add up the rules of every job.
        const stages = getList((flow as any)?.stages);
        const jobs = stages.flatMap((stage) => getList(stage?.jobs));

        return jobs.reduce((count: number, job) => count + getList(job?.rules).length, 0);
    }

    /**
     * Turns a scenario name or a recording id into a folder name part, the way the recorder helper does.
     *
     * @remarks
     * Compute-only. Lower-case letters and digits are kept, every other run of characters becomes one hyphen, edge
     * hyphens are dropped, and the part is cut to {@link SCENARIO_SLUG_LIMIT} characters; nothing is left to climb
     * out of the run folder. The helper names its folders the same way, so a local run's flows land where the helper
     * saved them.
     *
     * @param name - The scenario name or the recording id.
     * @returns The folder name part.
     */
    private static getScenarioSlug(name: string): string {
        // Drops one hyphen at each end; runs of hyphens were already folded into one.
        const trimHyphens = (text: string): string => {
            const startIndex = text.startsWith('-') ? 1 : 0;
            const endIndex = text.endsWith('-') ? text.length - 1 : text.length;

            return text.slice(startIndex, Math.max(startIndex, endIndex));
        };

        // Fold, trim, cut, and trim again, as the helper does.
        const foldedText = trimHyphens(name.toLowerCase().replaceAll(UNSAFE_SLUG_PATTERN, '-'));
        const slug = trimHyphens(foldedText.slice(0, SCENARIO_SLUG_LIMIT));

        return slug.length > 0
            ? slug
            : DEFAULT_SCENARIO_SLUG;
    }

    /**
     * Creates an empty run state.
     *
     * @returns The idle state.
     */
    private static newIdleState(): AutonomousRunState {
        return {
            effort: '',
            finishedAt: '',
            harnessName: '',
            harnessType: '',
            hubUrl: '',
            isHub: false,
            isRecording: true,
            isSandbox: false,
            message: '',
            model: '',
            outcome: '',
            phase: 'idle',
            recorderNames: [],
            runFolder: '',
            runId: '',
            sessionId: '',
            startedAt: '',
            timeoutMinutes: 0
        };
    }

    /**
     * Creates the result of a completed event that carried none, so the run still ends.
     *
     * @param event - The completed event.
     * @returns A failed result with no flows.
     */
    private static newMissingResult(event: HarnessRunEvent): HarnessRunResult {
        return {
            durationMilliseconds: 0,
            errors: ['the run ended without a result'],
            exitCode: null,
            finalMessage: '',
            flows: [],
            harness: '',
            runId: event.runId,
            status: 'failed'
        };
    }

    /**
     * Creates the run folder once the runner accepted the run, writes the first run summary, and opens the
     * transcript.
     *
     * @param runsFolder - The absolute runs folder.
     * @returns The absolute run folder.
     */
    private async openRunFolder(runsFolder: string): Promise<string> {
        // Create the folder and keep it with the run.
        const runFolder = await G4AutonomousRunService.newRunFolder(runsFolder);

        this.setState({ ...this._state, runFolder });

        // Write the first summary, then open the transcript the events go to.
        await fsPromises.writeFile(path.join(runFolder, 'run.json'), G4AutonomousRunService.convertToJsonText(this._state), 'utf8');
        this._eventsStream = fs.createWriteStream(path.join(runFolder, 'events.jsonl'), { encoding: 'utf8' });

        return runFolder;
    }

    /**
     * Clears what the previous run left behind and takes the runner of the new run.
     *
     * @param runner - The runner of the new run.
     */
    private resetRun(runner: HarnessRunner): void {
        this._events = [];
        this._eventsStream = undefined;
        this._isCompleted = false;
        this._lastErrorText = '';
        this._runner = runner;
        this._scenarios = [];

        this.sendChange({ kind: 'scenarios', scenarios: [] });
    }

    /**
     * Sends a change to every listener; a failing listener does not stop the others.
     *
     * @param change - The change.
     */
    private sendChange(change: AutonomousRunChange): void {
        for (const listener of this._listeners) {
            try {
                listener(change);
            } catch (error: unknown) {
                this._logger.warning(`Autonomous run: a listener failed: ${Utilities.resolveErrorMessage(error)}`);
            }
        }
    }

    /**
     * Replaces the run state and tells the listeners.
     *
     * @param state - The new state.
     */
    private setState(state: AutonomousRunState): void {
        this._state = state;
        this.sendChange({ kind: 'state', state: { ...state } });
    }

    /**
     * Writes the shared files of a finished run into its folder and shows its scenarios.
     *
     * @remarks
     * Every path comes from {@link getRunFiles}, whose folder names cannot climb out of the run folder. Files are
     * written flows first and run.json last, so a complete run.json means a complete folder.
     *
     * @param state - The finished run state.
     * @param result - The run result.
     */
    private async writeRunResult(state: AutonomousRunState, result: HarnessRunResult): Promise<void> {
        const runFiles = G4AutonomousRunService.getRunFiles({ result, state });

        // Show the result's scenarios, which replace the stopped recordings shown while the run ran.
        this._scenarios = structuredClone(runFiles.scenarios);
        this.sendChange({ kind: 'scenarios', scenarios: [...this._scenarios] });

        // A run that never opened a folder has nothing to write.
        if (state.runFolder.length === 0) {
            return;
        }

        for (const runFile of runFiles.files) {
            const filePath = path.join(state.runFolder, runFile.relativePath);

            await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
            await fsPromises.writeFile(filePath, runFile.text, 'utf8');
        }
    }
}

// Compile-time contracts are kept after the executable code: interfaces come before type aliases, and within
// each group a declaration is followed by the contracts it depends on, otherwise the order is A-Z.

/**
 * A run change that carries one new console line.
 */
export interface AutonomousRunEventChange {
    /** The new line. */
    entry: AutonomousRunEventEntry;

    /** Tells the change apart from the other kinds. */
    kind: 'event';
}

/**
 * The shared files and the scenarios of a finished run.
 */
export interface AutonomousRunFiles {
    /** The files to write, flows first and run.json last. */
    files: AutonomousRunFile[];

    /** The scenarios, one per flow of the result. */
    scenarios: AutonomousScenario[];
}

/**
 * One shared file a finished run writes.
 */
export interface AutonomousRunFile {
    /** The path relative to the run folder, with forward slashes. */
    relativePath: string;

    /** The file text. */
    text: string;
}

/**
 * A run change that carries the scenarios after they changed.
 */
export interface AutonomousRunScenariosChange {
    /** Tells the change apart from the other kinds. */
    kind: 'scenarios';

    /** Every scenario, in order. */
    scenarios: AutonomousScenario[];
}

/**
 * Constructor options of the run service.
 */
export interface AutonomousRunServiceOptions {
    /** The runner that asks the G4 Hub to run the harness. */
    hubRunner: HarnessRunner;

    /** The runner that starts the harness on this machine. */
    localRunner: HarnessRunner;

    /** Logger for the run lifecycle. */
    logger: Logger;
}

/**
 * Everything the run page needs to show the current or last run.
 */
export interface AutonomousRunSnapshot {
    /** The latest console lines, oldest first. */
    events: AutonomousRunEventEntry[];

    /** The scenarios of the run. */
    scenarios: AutonomousScenario[];

    /** The run state. */
    state: AutonomousRunState;
}

/**
 * One console line as kept for the page.
 */
export interface AutonomousRunEventEntry {
    /** What the line reports. */
    kind: AutonomousAgentEventKind;

    /** One line of text. */
    text: string;

    /** When the event arrived, as an ISO time. */
    time: string;
}

/**
 * One scenario as the page and scenarios.json show it: a stopped recording while the run runs, a flow of the result
 * once it ended.
 */
export interface AutonomousScenario {
    /** The saved flow, relative to the run folder; empty when none was saved. */
    flowPath: string;

    /** The scenario folder, relative to the run folder; empty while the run runs. */
    folder: string;

    /** The scenario number, from 1. */
    index: number;

    /** The scenario name, or the recording it was made from when the runner does not name scenarios. */
    name: string;

    /** The agent's note on the scenario, or the stopped recording's line while the run runs. */
    note: string;

    /** The recorder the recording ran on; empty when the runner does not know it. */
    recorder: string;

    /** The recording state: stopped (while the run runs), saved, or empty. */
    recording: string;

    /** The recording id; empty while the run runs. */
    recordingId: string;

    /** The agent's verdict: pending, passed, failed, or skipped. */
    result: string;

    /** The number of actions in the saved flow. */
    ruleCount: number;
}

/**
 * What the run page starts a run with: the contract request, the runner, and the page's names for the run.
 */
export interface AutonomousRunStart {
    /** The harness name of the settings, shown on the page. */
    harnessName: string;

    /** The Hub base URL a Hub run is sent to, shown on the page; ignored for a run on this machine. */
    hubUrl: string;

    /** Whether the Hub runs the run; false runs it on this machine. */
    isHub: boolean;

    /** The run request, the same for both runners. */
    request: HarnessRunRequest;

    /** The absolute runs folder the run folder is created in; empty when no workspace is open. */
    runsFolder: string;
}

/**
 * A run change that carries the new run state.
 */
export interface AutonomousRunStateChange {
    /** Tells the change apart from the other kinds. */
    kind: 'state';

    /** The new state. */
    state: AutonomousRunState;
}

/**
 * The state of the current or last run.
 */
export interface AutonomousRunState {
    /** The reasoning effort the run uses; empty for the tool's own. */
    effort: string;

    /** When the run ended, as an ISO time; empty while it runs. */
    finishedAt: string;

    /** The harness name of the settings the run was started with. */
    harnessName: string;

    /** The harness type; empty before the first run. */
    harnessType: string;

    /** The Hub base URL of a Hub run; empty for a run on this machine. */
    hubUrl: string;

    /** Whether the Hub runs this run. */
    isHub: boolean;

    /** Whether the run records scenarios; false for a session that records nothing. */
    isRecording: boolean;

    /** Whether the harness runs inside a sandbox partition on this machine. */
    isSandbox: boolean;

    /** One sentence about the current step or the outcome. */
    message: string;

    /** The model the run uses; empty for the tool's own. */
    model: string;

    /** How the run ended; empty until it does. */
    outcome: HarnessRunStatus | '';

    /** Where the run is in its lifecycle. */
    phase: AutonomousRunPhase;

    /** The names of the recorders the agent records with. */
    recorderNames: string[];

    /** The absolute run folder; empty until the runner accepted the run. */
    runFolder: string;

    /** The run id the runner gave the run; empty until its run event. */
    runId: string;

    /** The agent's session id, once the harness reports it. */
    sessionId: string;

    /** When the run started, as an ISO time. */
    startedAt: string;

    /** The run's time limit, in minutes; 0 means no limit. */
    timeoutMinutes: number;
}

/**
 * The inputs of {@link G4AutonomousRunService.getOutcomeMessage}.
 */
export interface OutcomeMessageOptions {
    /** Whether the run recorded; false for a session that records nothing. */
    isRecording: boolean;

    /** How the run ended. */
    outcome: HarnessRunStatus;

    /** Why a failed run failed; empty when no reason is known. */
    reason: string;

    /** The scenarios with a saved flow. */
    savedCount: number;

    /** All scenarios. */
    totalCount: number;
}

/**
 * The inputs of {@link G4AutonomousRunService.getRunFiles}.
 */
export interface RunFilesOptions {
    /** The run result. */
    result: HarnessRunResult;

    /** The finished run state, written into run.json. */
    state: object;
}

/** A change of the run, sent to listeners: a console line, new scenarios, or a new state. */
export type AutonomousRunChange = AutonomousRunEventChange | AutonomousRunScenariosChange | AutonomousRunStateChange;

/** Where a run is in its lifecycle. */
export type AutonomousRunPhase = 'finished' | 'idle' | 'running' | 'starting' | 'stopping';

/** Where a run runs: on this machine (the local runner) or on the G4 Hub (the Hub runner). */
export type AutonomousRunnerName = 'hub' | 'local';
