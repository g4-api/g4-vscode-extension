/*
 * Owns an autonomous run that a G4 Hub runs: asks the Hub to start the harness, follows the run's event stream,
 * stops the run on request, and saves the result (the agent's answer and every flow) into a local run folder.
 *
 * RESOURCES:
 * Hub harnesses API: g4-services docs/rest-api/harnesses.md (run events as Server-Sent Events)
 * Run folder layout: brief.md, events.jsonl, scenarios.json, scenarios/<nn-recordingId>/flow.json, final-message.md,
 * run.json
 */
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

import { Utilities } from '../extensions/utilities';

import { G4AutonomousRunService } from './g4-autonomous-run-service';
import { G4AutonomousSettings } from './g4-autonomous-settings';
import { G4BrandingService } from './g4-branding-service';
import {
    G4HubEventStreamReader,
    G4HubHarnessClient
} from './g4-hub-harness-client';

import type { Logger } from '../logging/logger';

import type { AutonomousAgentEventKind } from './g4-autonomous-harness';
import type {
    AutonomousRunChange,
    AutonomousRunEventEntry,
    AutonomousRunState,
    AutonomousScenario
} from './g4-autonomous-run-service';
import type {
    HubHarnessChoice,
    HubRecorderChoice,
    HubRunEvent,
    HubRunResult
} from './g4-hub-harness-client';

// Fallback G4 Hub endpoint when the manifest names no g4Server, matching the rest of the extension.
const DEFAULT_HUB_URL = 'http://localhost:9944';

// Most recent agent events kept for the page; the local runner keeps the same number.
const EVENT_HISTORY_LIMIT = 200;

// Media type of the run event stream the run route answers with by default.
const EVENT_STREAM_MEDIA_TYPE = 'text/event-stream';

// How long the harness and recorder lists may take; both are in-memory Hub reads.
const LIST_TIMEOUT_MILLISECONDS = 10000;

// How long the stop route may take before the stream is closed instead, which also stops the run on the Hub.
const STOP_TIMEOUT_MILLISECONDS = 10000;

// How long a stopped run may take to send its completed event (which carries the flows) before the stream is closed.
const STOP_GRACE_MILLISECONDS = 60000;

/**
 * Runs one autonomous run on the G4 Hub at a time and reports its progress to listeners (the run page).
 *
 * @remarks
 * The second runner of the Autonomous tab, kept apart from the local runner ({@link G4AutonomousRunService}): the
 * Hub starts the harness on its own machine, records through a recorder registered on the Hub, and streams the
 * run's events back as Server-Sent Events. The Hub decides what a run may do, so this service checks only what it
 * needs itself (a workspace for the run folder and a readable time limit) and reports every refusal the Hub
 * answers with. The Hub keeps nothing after a run, so the completed event's result is the only copy of the flows:
 * this service writes it into a local run folder laid out like the local runner's. It reports the same changes
 * (state, events, scenarios) as the local runner, so the page renders both alike. Parsing and file mapping live
 * in the compute-only {@link G4HubHarnessClient}; this service owns the network, the files, and the run state.
 * The G4 authentication is sent only in the run request and is never logged or written.
 */
export class G4HubHarnessRunService {
    /** Aborts the run's request and stream; closing the stream also stops the run on the Hub. */
    private _abortController: AbortController | undefined;

    /** The latest console lines, oldest first, at most {@link EVENT_HISTORY_LIMIT}. */
    private _events: AutonomousRunEventEntry[] = [];

    /** The run's transcript file (events.jsonl); open while the stream is read. */
    private _eventsStream: fs.WriteStream | undefined;

    /** Whether the user pressed Stop, so a stream that ends without a result reads as stopped. */
    private _isStopRequested = false;

    /** The last error the Hub or the agent reported, used to explain a failed run. */
    private _lastErrorText = '';

    /** Receives every run change; the run page registers while it is open. */
    private readonly _listeners = new Set<(change: AutonomousRunChange) => void>();

    /** Logger for the run's lifecycle; never receives the prompt text or the authentication. */
    private readonly _logger: Logger;

    /** The result the completed event carried; undefined until it arrives. */
    private _result: HubRunResult | undefined;

    /** The Hub's run id from the run event; empty until it arrives. */
    private _runId = '';

    /** The scenarios of the finished run, one per recording the agent stopped. */
    private _scenarios: AutonomousScenario[] = [];

    /** The run's state; `idle` before the first run. */
    private _state: HubRunState = G4HubHarnessRunService.newIdleState();

    /** Timer that closes the stream when a stopped run does not end in time. */
    private _stopGraceTimer: NodeJS.Timeout | undefined;

    /**
     * Creates the Hub run service.
     *
     * @param options - The logger.
     */
    constructor(options: HubHarnessRunServiceOptions) {
        this._logger = options.logger;
    }

    /**
     * Whether a run is being started, running, or stopping.
     */
    public get isRunning(): boolean {
        return ['starting', 'running', 'stopping'].includes(this._state.phase);
    }

    /**
     * Everything the run page needs to show the current or last Hub run.
     */
    public get snapshot(): HubRunSnapshot {
        return {
            events: [...this._events],
            scenarios: [...this._scenarios],
            state: {
                ...this._state,
                recorderNames: [...this._state.recorderNames],
                toolServers: [...this._state.toolServers]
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
     * Reads the harnesses and the recorders a Hub run can use from the Hub.
     *
     * @remarks
     * Asks both lists at once. A Hub that does not answer, or answers with an error, yields empty lists and an
     * issue the form shows, so the form says why it has nothing to offer.
     *
     * @param hubUrl - The Hub base URL.
     * @returns The choices, and an issue when the Hub did not list them.
     */
    public static async getChoices(hubUrl: string): Promise<HubRunChoices> {
        try {
            // Read both lists in parallel; either failure explains the empty form.
            const [harnessBody, recorderBody] = await Promise.all([
                G4HubHarnessRunService.getJson(G4HubHarnessClient.getHarnessesUrl(hubUrl)),
                G4HubHarnessRunService.getJson(G4HubHarnessClient.getRecordersUrl(hubUrl))
            ]);

            return {
                harnesses: G4HubHarnessClient.convertFromHarnessList(harnessBody),
                issue: '',
                recorders: G4HubHarnessClient.convertFromRecorderList(recorderBody)
            };
        } catch (error: unknown) {
            const reason = Utilities.resolveErrorMessage(error);

            return {
                harnesses: [],
                issue: G4BrandingService.getText(`The {hub} at ${hubUrl} did not list its harnesses and recorders: ${reason}`),
                recorders: []
            };
        }
    }

    /**
     * Asks the Hub to start a run and follows it in the background.
     *
     * @remarks
     * The request goes out first; the run folder is created only once the Hub accepted the run, so a refused start
     * (400, 404, 409) leaves nothing behind and its reason goes back to the form. An accepted run streams its
     * events until the completed event, which {@link finishRun} turns into the run folder's files.
     *
     * @param request - What the user picked on the run page.
     * @returns An empty string when the run started, or why it did not.
     */
    public async startRun(request: HubRunStartRequest): Promise<string> {
        // Refuse only what this side needs: one run at a time, a workspace for the folder, and a readable limit.
        if (this.isRunning) {
            return 'An autonomous run is already running.';
        }

        if (request.workspaceFolder.length === 0) {
            return G4BrandingService.getText('Open a {product} project folder before starting an autonomous run.');
        }

        const isTimeoutValid = Number.isFinite(request.timeoutMinutes) && request.timeoutMinutes >= 0;

        if (!isTimeoutValid) {
            return 'The time limit must be a number of minutes, or empty for no limit.';
        }

        // Build the request from the manifest's Hub and authentication; the Hub validates the rest.
        const manifest = Utilities.getManifest();
        const hubUrl = Utilities.getG4Endpoint() || DEFAULT_HUB_URL;
        const timeoutMinutes = G4AutonomousSettings.resolveTimeoutMinutes(request.timeoutMinutes);
        const runRequest = G4HubHarnessClient.newRunRequest({
            authentication: manifest?.authentication ?? { token: '' },
            effort: request.effort,
            harnessName: request.harnessName,
            hubUrl,
            model: request.model,
            prompt: request.prompt,
            recorder: request.recorder,
            timeoutMinutes
        });

        // Mark the run as starting at once, so a second click cannot start another one.
        const isRecording = request.recorder.length > 0;
        const recorderNames = isRecording
            ? [request.recorder]
            : [];

        this.resetRun();
        this.setState({
            ...G4HubHarnessRunService.newIdleState(),
            effort: request.effort,
            harnessName: request.harnessName,
            hubUrl,
            isRecording,
            message: G4BrandingService.getText('Asking the {hub} to start the run.'),
            model: request.model,
            phase: 'starting',
            recorderNames,
            startedAt: new Date().toISOString(),
            timeoutMinutes
        });

        // Send the run; the response opens with the event stream once the Hub has started the harness.
        const abortController = new AbortController();
        let response: Response;

        this._abortController = abortController;

        try {
            response = await fetch(runRequest.url, {
                body: runRequest.body,
                headers: { Accept: EVENT_STREAM_MEDIA_TYPE, 'Content-Type': 'application/json' },
                method: 'POST',
                signal: abortController.signal
            });
        } catch (error: unknown) {
            const reason = Utilities.resolveErrorMessage(error);

            return this.resetStart(G4BrandingService.getText(`The {hub} does not answer at ${hubUrl}: ${reason}`));
        }

        // A refused start is reported with the Hub's own reason, and nothing is written.
        const isStreamOpen = response.ok && response.body !== null;

        if (!isStreamOpen) {
            const bodyText = await response.text().catch(() => '');

            return this.resetStart(G4HubHarnessClient.getStartFailureMessage(response.status, bodyText));
        }

        // The Hub accepted the run: create the run folder and the transcript, then follow the stream.
        try {
            const settings = G4AutonomousSettings.resolveAutonomousSettings(manifest);
            const runFolder = await G4AutonomousRunService.newRunFolder(path.resolve(request.workspaceFolder, settings.runsFolder));

            await this.writeRunStart(runFolder, request.prompt);
            this.setState({
                ...this._state,
                message: G4BrandingService.getText('The agent is running on the {hub}.'),
                phase: 'running',
                runFolder
            });
        } catch (error: unknown) {
            // Without a folder the result has nowhere to go, so the stream is closed, which stops the Hub run.
            abortController.abort();

            return this.resetStart(`The run did not start: ${Utilities.resolveErrorMessage(error)}`);
        }

        // Log where the run goes, without the prompt or the authentication, then read the stream in the background.
        const modelText = request.model || '(default)';
        const effortText = request.effort || '(default)';

        this._logger.information(
            `Autonomous Hub run started with ${request.harnessName} on ${hubUrl}, model ${modelText}, effort ${effortText}, in ${this._state.runFolder}.`);
        void this.readEvents(response.body as ReadableStream<Uint8Array>);

        return '';
    }

    /**
     * Stops the Hub run and waits for its result.
     *
     * @remarks
     * Sends the stop route with the run id from the run event, so the Hub ends the harness, stops open recordings,
     * and still sends the completed event with every flow. The stream is closed (which also stops the run on the
     * Hub, without a result) only when there is no run id yet, the stop route cannot be reached, or the result does
     * not arrive within {@link STOP_GRACE_MILLISECONDS}.
     *
     * @returns A promise that resolves once the stop was sent.
     */
    public async stopRun(): Promise<void> {
        // Only a running run can be stopped; a starting run has no stream to close yet.
        if (this._state.phase !== 'running') {
            return;
        }

        // Remember that the user stopped the run, then tell the page.
        this._isStopRequested = true;
        this.setState({ ...this._state, message: G4BrandingService.getText('Stopping the agent on the {hub}.'), phase: 'stopping' });
        this._logger.information('Autonomous Hub run: stopping the run at the user\'s request.');

        // Without a run id the stop route cannot be named, so closing the stream is the stop.
        if (this._runId.length === 0) {
            this._abortController?.abort();
            return;
        }

        // Ask the Hub to stop; an unreachable stop route leaves closing the stream as the stop.
        try {
            await fetch(G4HubHarnessClient.getStopUrl(this._state.hubUrl, this._runId), {
                method: 'DELETE',
                signal: AbortSignal.timeout(STOP_TIMEOUT_MILLISECONDS)
            });
        } catch (error: unknown) {
            this._logger.warning(`Autonomous Hub run: the stop route failed, closing the stream: ${Utilities.resolveErrorMessage(error)}`);
            this._abortController?.abort();
            return;
        }

        // Wait for the completed event, which carries the flows; close the stream when it does not come in time.
        this._stopGraceTimer = setTimeout(() => {
            this._abortController?.abort();
        }, STOP_GRACE_MILLISECONDS);
    }

    /**
     * Applies one event of the stream: keeps it in the transcript, remembers the run data it carries, and shows it.
     *
     * @param event - The event.
     */
    private addEvent(event: HubRunEvent): void {
        // Keep the event as received in the transcript.
        this._eventsStream?.write(`${event.dataText}\n`);

        // Remember the run id, the session, the result, and the last error; they explain and close the run.
        if (event.kind === 'run' && event.runId.length > 0) {
            this._runId = event.runId;
        }

        const isFirstSession = event.kind === 'session' && this._state.sessionId.length === 0 && event.text.length > 0;

        if (isFirstSession) {
            this.setState({ ...this._state, sessionId: event.text });
        }

        if (event.kind === 'completed') {
            this._result = event.result;
        }

        if (event.kind === 'error') {
            this._lastErrorText = event.text;
        }

        // Show the event as a console line when it is one and has text.
        const consoleKind = G4HubHarnessClient.convertToConsoleKind(event.kind);
        const isConsoleLine = consoleKind !== '' && event.text.length > 0;

        if (isConsoleLine) {
            this.addEventEntry(consoleKind, event.text);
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
     * Closes the run: writes the result into the run folder and reports the outcome.
     *
     * @remarks
     * Runs once, when the stream ends for any reason. With a result, the flows, the ledger, the answer, and
     * run.json are written; without one (the stream was closed or lost), only run.json is written, since the Hub
     * keeps nothing to fetch later.
     *
     * @param streamFailure - Why the stream ended early; empty when it ended normally or by a stop.
     */
    private async finishRun(streamFailure: string): Promise<void> {
        // Stop waiting for the result, and close the transcript.
        clearTimeout(this._stopGraceTimer);
        this._stopGraceTimer = undefined;
        this._abortController = undefined;

        const eventsStream = this._eventsStream;

        this._eventsStream = undefined;

        if (eventsStream) {
            await new Promise((resolve) => eventsStream.end(resolve));
        }

        // Decide the outcome and explain it, counting the flows the result kept.
        const result = this._result;
        const outcome = G4HubHarnessClient.getOutcome(result, this._isStopRequested);
        const flows = result?.flows ?? [];
        const reason = this.getFailureReason(streamFailure, result);
        const message = G4HubHarnessClient.getOutcomeMessage({
            isRecording: this._state.isRecording,
            outcome,
            reason,
            savedCount: flows.filter((flowEntry) => flowEntry.flow !== null).length,
            totalCount: flows.length
        });
        const finishedState: HubRunState = {
            ...this._state,
            finishedAt: new Date().toISOString(),
            message,
            outcome,
            phase: 'finished'
        };

        // Save the result, the only copy of the flows, then tell the page.
        await this.writeRunResult(finishedState, result).catch((error: unknown) => {
            this._logger.error(`Autonomous Hub run: saving the run result failed: ${Utilities.resolveErrorMessage(error)}`);
        });

        this._logger.information(`Autonomous Hub run finished (${outcome}): ${message}`);
        this.setState(finishedState);
    }

    /**
     * Explains why a Hub run failed, from the most to the least specific source.
     *
     * @param streamFailure - Why the stream ended early; empty when it ended normally.
     * @param result - The Hub's result, or undefined when none arrived.
     * @returns The broken stream, the Hub's last error, the last error event, or an empty string.
     */
    private getFailureReason(streamFailure: string, result: HubRunResult | undefined): string {
        // A broken stream explains the run best, since the Hub stopped the run when it broke.
        if (streamFailure.length > 0) {
            return streamFailure;
        }

        // Then the last error the Hub put in its result, then the last error event of the stream.
        const resultError = result?.errors.at(-1) ?? '';

        return resultError.length > 0
            ? resultError
            : this._lastErrorText;
    }

    /**
     * Reads a JSON list from the Hub.
     *
     * @param url - The list URL.
     * @returns The parsed body.
     * @throws {Error} When the Hub does not answer in time, answers with an error status, or sends no JSON.
     */
    private static async getJson(url: string): Promise<unknown> {
        const response = await fetch(url, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(LIST_TIMEOUT_MILLISECONDS)
        });

        // A route the Hub does not have (an older Hub) answers 404, which says why the list is empty.
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} from ${url}`);
        }

        return JSON.parse(await response.text());
    }

    /**
     * Creates an empty Hub run state.
     *
     * @returns The idle state.
     */
    private static newIdleState(): HubRunState {
        return {
            effort: '',
            finishedAt: '',
            harnessName: '',
            hubUrl: '',
            isHub: true,
            isRecording: false,
            isSandbox: false,
            message: '',
            model: '',
            outcome: '',
            phase: 'idle',
            recorderNames: [],
            runFolder: '',
            sessionId: '',
            startedAt: '',
            timeoutMinutes: 0,
            toolServers: []
        };
    }

    /**
     * Reads the run's event stream until it ends, then closes the run.
     *
     * @remarks
     * Decodes the bytes as a stream, so a character split between two chunks is kept whole, and hands the text to
     * {@link G4HubEventStreamReader}. A stream that fails (the connection was lost or closed) ends the run too; a
     * failure caused by the user's stop is not reported as one.
     *
     * @param body - The response body.
     */
    private async readEvents(body: ReadableStream<Uint8Array>): Promise<void> {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        const streamReader = new G4HubEventStreamReader();
        let streamFailure = '';

        try {
            // Apply every event as its message completes.
            for (;;) {
                const { done, value } = await reader.read();

                if (done) {
                    break;
                }

                streamReader.addText(decoder.decode(value, { stream: true })).forEach((event) => this.addEvent(event));
            }

            // Apply what the last bytes and an unfinished last message hold.
            streamReader.addText(decoder.decode()).forEach((event) => this.addEvent(event));
            streamReader.close().forEach((event) => this.addEvent(event));
        } catch (error: unknown) {
            // A stream closed for a stop ends quietly; any other loss is the run's failure.
            const reason = Utilities.resolveErrorMessage(error);

            streamFailure = this._isStopRequested
                ? ''
                : G4BrandingService.getText(`the connection to the {hub} was lost: ${reason}`);
        }

        await this.finishRun(streamFailure);
    }

    /**
     * Clears what the previous run left behind.
     */
    private resetRun(): void {
        this._events = [];
        this._isStopRequested = false;
        this._lastErrorText = '';
        this._result = undefined;
        this._runId = '';
        this._scenarios = [];

        this.sendChange({ kind: 'scenarios', scenarios: [] });
    }

    /**
     * Returns the run to idle after a start that did not happen, and passes the reason on.
     *
     * @remarks
     * Nothing was written, so the page goes back to the form, where the reason is shown.
     *
     * @param reason - Why the run did not start.
     * @returns The reason.
     */
    private resetStart(reason: string): string {
        this._abortController = undefined;
        this._logger.warning(`Autonomous Hub run did not start: ${reason}`);
        this.setState({ ...this._state, message: reason, phase: 'idle' });

        return reason;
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
                this._logger.warning(`Autonomous Hub run: a listener failed: ${Utilities.resolveErrorMessage(error)}`);
            }
        }
    }

    /**
     * Replaces the run state and tells the listeners.
     *
     * @param state - The new state.
     */
    private setState(state: HubRunState): void {
        this._state = state;
        this.sendChange({ kind: 'state', state: { ...state } });
    }

    /**
     * Writes the files of a finished run into its folder and shows its scenarios.
     *
     * @remarks
     * Every path comes from {@link G4HubHarnessClient.convertToRunFiles}, which keeps recording ids from climbing
     * out of the folder. A run that ended without a result gets only its run.json.
     *
     * @param state - The finished run state.
     * @param result - The Hub's result, or undefined when none arrived.
     */
    private async writeRunResult(state: HubRunState, result: HubRunResult | undefined): Promise<void> {
        const runFolder = state.runFolder;

        // Without a result there is only the run summary to keep.
        if (!result) {
            await fsPromises.writeFile(path.join(runFolder, 'run.json'), `${JSON.stringify({ ...state, exitCode: null }, null, 2)}\n`, 'utf8');
            return;
        }

        // Write every file, flows first and run.json last, so a complete run.json means a complete folder.
        const runFiles = G4HubHarnessClient.convertToRunFiles({ result, state });

        for (const runFile of runFiles.files) {
            const filePath = path.join(runFolder, runFile.relativePath);

            await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
            await fsPromises.writeFile(filePath, runFile.text, 'utf8');
        }

        // Show the scenarios the flows make.
        this._scenarios = structuredClone(runFiles.scenarios);
        this.sendChange({ kind: 'scenarios', scenarios: [...this._scenarios] });
    }

    /**
     * Writes the files a Hub run starts with: the prompt it was sent, the transcript, and a first run summary.
     *
     * @remarks
     * The Hub wraps the prompt in a brief of its own, so brief.md holds the prompt as it was sent and says so. The
     * transcript stays open while the stream is read.
     *
     * @param runFolder - The run folder.
     * @param prompt - The prompt the Hub received.
     */
    private async writeRunStart(runFolder: string, prompt: string): Promise<void> {
        const briefText = [
            G4BrandingService.getText('# Prompt sent to the {hub}'),
            '',
            G4BrandingService.getText('The {hub} wraps this prompt in its own brief before the agent receives it.'),
            '',
            prompt.trim(),
            ''
        ].join('\n');

        await fsPromises.writeFile(path.join(runFolder, 'brief.md'), briefText, 'utf8');
        await fsPromises.writeFile(path.join(runFolder, 'run.json'), `${JSON.stringify({ ...this._state, runFolder }, null, 2)}\n`, 'utf8');
        this._eventsStream = fs.createWriteStream(path.join(runFolder, 'events.jsonl'), { encoding: 'utf8' });
    }
}

// Compile-time contracts are kept after the executable code: interfaces come before type aliases, and within
// each group a declaration is followed by the contracts it depends on, otherwise the order is A-Z.

/**
 * Constructor options of the Hub run service.
 */
export interface HubHarnessRunServiceOptions {
    /** Logger for the run lifecycle. */
    logger: Logger;
}

/**
 * What a Hub run can be started with, as the Hub lists it.
 */
export interface HubRunChoices {
    /** The harnesses the Hub runs. */
    harnesses: HubHarnessChoice[];

    /** Why the lists are empty when reading the Hub failed; empty otherwise. */
    issue: string;

    /** The recorders registered on the Hub. */
    recorders: HubRecorderChoice[];
}

/**
 * Everything the run page needs to show the current or last Hub run; the local runner's snapshot shape.
 */
export interface HubRunSnapshot {
    /** The latest console lines, oldest first. */
    events: AutonomousRunEventEntry[];

    /** The scenarios of the finished run. */
    scenarios: AutonomousScenario[];

    /** The run state. */
    state: HubRunState;
}

/**
 * The state of the current or last Hub run: the local runner's state plus where the run runs.
 */
export interface HubRunState extends AutonomousRunState {
    /** The Hub base URL the run was sent to. */
    hubUrl: string;

    /** Always true; tells the page that the Hub runs this run. */
    isHub: boolean;
}

/**
 * What the user picked on the run page for a Hub run.
 */
export interface HubRunStartRequest {
    /** The reasoning effort; empty for the harness's default. */
    effort: string;

    /** The harness name, as the Hub lists it. */
    harnessName: string;

    /** The model; empty for the harness's default. */
    model: string;

    /** What the agent is asked to do; the Hub refuses an empty prompt. */
    prompt: string;

    /** The registered recorder name; empty for a session that records nothing. */
    recorder: string;

    /** The run's time limit, in minutes; 0 keeps the harness's own. NaN or a negative number is refused. */
    timeoutMinutes: number;

    /** The workspace folder the runs folder is resolved against; empty when none is open. */
    workspaceFolder: string;
}
