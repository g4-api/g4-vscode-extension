/*
 * The Hub runner of autonomous runs: sends the shared run request to the G4 Hub, follows the run's event stream,
 * and stops the run on request. The run service saves the result the Hub returns.
 *
 * RESOURCES:
 * Hub harnesses API: g4-services docs/rest-api/harnesses.md (run events as Server-Sent Events)
 * Run contract: g4-harness-run-contract.ts (mirror of the Hub's HarnessModels.cs)
 * Hub-only working file in the run folder: brief.md (the prompt as it was sent)
 */
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

import { Utilities } from '../extensions/utilities';

import { G4BrandingService } from './g4-branding-service';
import {
    G4HubEventStreamReader,
    G4HubHarnessClient
} from './g4-hub-harness-client';

import type { Logger } from '../logging/logger';

import type {
    HarnessRunEvent,
    HarnessRunner,
    HarnessRunRequest,
    HarnessRunResult,
    HarnessRunStartOptions
} from './g4-harness-run-contract';
import type { HubRecorderChoice } from './g4-hub-harness-client';

// Media type of the run event stream the run route answers with by default.
const EVENT_STREAM_MEDIA_TYPE = 'text/event-stream';

// How long the recorder list may take; it is an in-memory Hub read.
const LIST_TIMEOUT_MILLISECONDS = 10000;

// How long the stop route may take before the stream is closed instead, which also stops the run on the Hub.
const STOP_TIMEOUT_MILLISECONDS = 10000;

// How long a stopped run may take to send its completed event (which carries the flows) before the stream is closed.
const STOP_GRACE_MILLISECONDS = 60000;

/**
 * Runs one autonomous run on the G4 Hub at a time and reports it through the shared run contract.
 *
 * @remarks
 * The Hub starts the harness on its own machine, records through the recorders registered on the Hub, and streams
 * the run's events back as Server-Sent Events; those events are the contract's, so they are passed on as they come.
 * The Hub decides what a run may do, so this runner sends the request unchecked and reports every refusal with the
 * Hub's own reason. The run folder is opened only once the Hub accepted the run. A stream that ends without a
 * `completed` event (the connection was lost or closed) still ends with one, made here, so the run service always
 * sees the end of the run. The G4 authentication travels only in the request and is never logged or written here.
 */
export class G4HubHarnessRunner implements HarnessRunner {
    /** Aborts the run's request and stream; closing the stream also stops the run on the Hub. */
    private _abortController: AbortController | undefined;

    /** Resolves the Hub base URL a run is sent to. */
    private readonly _getHubUrl: () => string;

    /** The Hub base URL of the current run. */
    private _hubUrl = '';

    /** Whether a run is being started or runs, so a second start is refused. */
    private _isBusy = false;

    /** Whether the stream delivered the run's completed event. */
    private _isCompleted = false;

    /** Whether a stop was requested, so a stream that ends without a result reads as stopped. */
    private _isStopRequested = false;

    /** Logger for the run's lifecycle; never receives the prompt text, the environment, or the authentication. */
    private readonly _logger: Logger;

    /** Receives the run's events; set by the run's start. */
    private _onEvent: ((event: HarnessRunEvent) => void) | undefined;

    /** The run request. */
    private _request: HarnessRunRequest | undefined;

    /** The Hub's run id from the run event; empty until it arrives. */
    private _runId = '';

    /** When the run was accepted, in milliseconds since the epoch. */
    private _startedAt = 0;

    /** Timer that closes the stream when a stopped run does not end in time. */
    private _stopGraceTimer: NodeJS.Timeout | undefined;

    /**
     * Creates the Hub runner.
     *
     * @param options - The logger and the Hub address.
     */
    constructor(options: HubHarnessRunnerOptions) {
        this._getHubUrl = options.getHubUrl;
        this._logger = options.logger;
    }

    /**
     * Reads the recorders a Hub run can record with from the Hub.
     *
     * @remarks
     * A Hub that does not answer, or answers with an error, yields an empty list and an issue the form shows, so the
     * form says why it has nothing to offer.
     *
     * @param hubUrl - The Hub base URL.
     * @returns The recorders, and an issue when the Hub did not list them.
     */
    public static async getRecorders(hubUrl: string): Promise<HubRecorderChoices> {
        try {
            // Read the registry; a route the Hub does not have (an older Hub) answers 404, which says why it is empty.
            const url = G4HubHarnessClient.getRecordersUrl(hubUrl);
            const response = await fetch(url, {
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(LIST_TIMEOUT_MILLISECONDS)
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status} from ${url}`);
            }

            return {
                issue: '',
                recorders: G4HubHarnessClient.convertFromRecorderList(JSON.parse(await response.text()))
            };
        } catch (error: unknown) {
            const reason = Utilities.resolveErrorMessage(error);

            return {
                issue: G4BrandingService.getText(`The {hub} at ${hubUrl} did not list its recorders: ${reason}`),
                recorders: []
            };
        }
    }

    /**
     * Asks the Hub to start a run and follows it in the background.
     *
     * @remarks
     * The request goes out first; the run folder is opened only once the Hub accepted the run, so a refused start
     * (400, 404, 409) leaves nothing behind and its reason goes back to the form. An accepted run streams its events
     * until the completed event.
     *
     * @param options - The request and the run service's callbacks.
     * @returns An empty string when the run started, or why it did not.
     */
    public async start(options: HarnessRunStartOptions): Promise<string> {
        const { onEvent, openRunFolder, request } = options;

        // One run at a time.
        if (this._isBusy) {
            return 'An autonomous run is already running.';
        }

        // Hold the runner at once, so a second click cannot start another run, then send the request.
        const hubUrl = this._getHubUrl();
        const runRequest = G4HubHarnessClient.newRunRequest(hubUrl, request);
        const abortController = new AbortController();
        let response: Response;

        this.resetRun({ abortController, hubUrl, onEvent, request });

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

        // The Hub accepted the run: open the run folder and keep the prompt as it was sent.
        let runFolder: string;

        try {
            runFolder = await openRunFolder();

            await G4HubHarnessRunner.writeBrief(runFolder, request.prompt);
        } catch (error: unknown) {
            // Without a folder the result has nowhere to go, so the stream is closed, which stops the Hub run.
            abortController.abort();

            return this.resetStart(`The run did not start: ${Utilities.resolveErrorMessage(error)}`);
        }

        // Log where the run goes, without the prompt, the environment, or the authentication, then read the stream.
        const modelText = request.harness.model || '(default)';
        const effortText = request.harness.effort || '(default)';

        this._logger.information(
            `Autonomous Hub run started with ${request.harness.type} on ${hubUrl}, model ${modelText}, effort ${effortText}, in ${runFolder}.`);
        void this.readEvents(response.body as ReadableStream<Uint8Array>);

        return '';
    }

    /**
     * Stops the Hub run; the run still ends with its completed event, which carries every flow.
     *
     * @remarks
     * Sends the stop route with the run id from the run event, so the Hub ends the harness, stops open recordings,
     * and still sends the completed event. The stream is closed (which also stops the run on the Hub, without a
     * result) only when there is no run id yet, the stop route cannot be reached, or the result does not arrive
     * within {@link STOP_GRACE_MILLISECONDS}.
     *
     * @returns A promise that resolves once the stop was sent.
     */
    public async stop(): Promise<void> {
        // Only a running run can be stopped, and only once.
        const isStoppable = this._isBusy && !this._isStopRequested && this._abortController !== undefined;

        if (!isStoppable) {
            return;
        }

        this._isStopRequested = true;
        this._logger.information('Autonomous Hub run: stopping the run at the user\'s request.');

        // Without a run id the stop route cannot be named, so closing the stream is the stop.
        if (this._runId.length === 0) {
            this._abortController?.abort();
            return;
        }

        // Ask the Hub to stop; an unreachable stop route leaves closing the stream as the stop.
        try {
            await fetch(G4HubHarnessClient.getStopUrl(this._hubUrl, this._runId), {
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
     * Passes one event of the stream on, remembering the run id it carries.
     *
     * @remarks
     * Events after the completed event are dropped, since completed is always the last event of a run.
     *
     * @param event - The event.
     */
    private addEvent(event: HarnessRunEvent): void {
        // Nothing follows the end of the run.
        if (this._isCompleted) {
            return;
        }

        // Remember the run id for the stop route, and the end of the run.
        if (event.kind === 'run' && event.runId.length > 0) {
            this._runId = event.runId;
        }

        if (event.kind === 'completed') {
            this._isCompleted = true;
        }

        this._onEvent?.(event);
    }

    /**
     * Ends a run whose stream closed without a completed event, with a result made here.
     *
     * @remarks
     * The Hub keeps nothing after a run, so no flows come back: the run reads as stopped when the user asked to stop,
     * and as failed otherwise, with the reason in its errors.
     *
     * @param streamFailure - Why the stream ended early; empty when it ended without a reason.
     */
    private addMissingCompletion(streamFailure: string): void {
        // Name the failure; a stop needs no reason.
        const request = this._request as HarnessRunRequest;
        const status = this._isStopRequested
            ? 'stopped'
            : 'failed';
        const reason = streamFailure.length > 0
            ? streamFailure
            : G4BrandingService.getText('the {hub} ended the run without a result');
        const errors = status === 'failed'
            ? [reason]
            : [];
        const result: HarnessRunResult = {
            durationMilliseconds: Date.now() - this._startedAt,
            errors,
            exitCode: null,
            finalMessage: '',
            flows: [],
            harness: request.harness.type,
            runId: this._runId,
            status
        };

        this.addEvent({ kind: 'completed', result, runId: this._runId, text: `Run ${this._runId} ended: ${status}.` });
    }

    /**
     * Reads the run's event stream until it ends, then makes sure the run ended with its completed event.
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
            // Pass every event on as its message completes.
            for (;;) {
                const { done, value } = await reader.read();

                if (done) {
                    break;
                }

                streamReader.addText(decoder.decode(value, { stream: true })).forEach((event) => this.addEvent(event));
            }

            // Pass on what the last bytes and an unfinished last message hold.
            streamReader.addText(decoder.decode()).forEach((event) => this.addEvent(event));
            streamReader.close().forEach((event) => this.addEvent(event));
        } catch (error: unknown) {
            // A stream closed for a stop ends quietly; any other loss is the run's failure.
            const reason = Utilities.resolveErrorMessage(error);

            streamFailure = this._isStopRequested
                ? ''
                : G4BrandingService.getText(`the connection to the {hub} was lost: ${reason}`);
        }

        // Stop waiting for the result, end the run when the Hub did not, and free the runner.
        clearTimeout(this._stopGraceTimer);
        this._stopGraceTimer = undefined;
        this._abortController = undefined;

        if (!this._isCompleted) {
            this.addMissingCompletion(streamFailure);
        }

        this._isBusy = false;
    }

    /**
     * Clears what the previous run left behind and holds the runner for the new run.
     *
     * @param options - The new run's abort controller, Hub, event receiver, and request.
     */
    private resetRun(options: ResetRunOptions): void {
        this._abortController = options.abortController;
        this._hubUrl = options.hubUrl;
        this._isBusy = true;
        this._isCompleted = false;
        this._isStopRequested = false;
        this._onEvent = options.onEvent;
        this._request = options.request;
        this._runId = '';
        this._startedAt = Date.now();
    }

    /**
     * Frees the runner after a start that did not happen, and passes the reason on.
     *
     * @param reason - Why the run did not start.
     * @returns The reason.
     */
    private resetStart(reason: string): string {
        this._abortController = undefined;
        this._isBusy = false;
        this._logger.warning(`Autonomous Hub run did not start: ${reason}`);

        return reason;
    }

    /**
     * Writes the Hub run's brief: the prompt as it was sent.
     *
     * @remarks
     * The Hub wraps the prompt in a brief of its own, so brief.md holds the prompt as it was sent and says so.
     *
     * @param runFolder - The run folder.
     * @param prompt - The prompt the Hub received.
     */
    private static async writeBrief(runFolder: string, prompt: string): Promise<void> {
        const briefText = [
            G4BrandingService.getText('# Prompt sent to the {hub}'),
            '',
            G4BrandingService.getText('The {hub} wraps this prompt in its own brief before the agent receives it.'),
            '',
            prompt.trim(),
            ''
        ].join('\n');

        await fsPromises.writeFile(path.join(runFolder, 'brief.md'), briefText, 'utf8');
    }
}

// Compile-time contracts are kept after the executable code: interfaces come before type aliases, and within
// each group a declaration is followed by the contracts it depends on, otherwise the order is A-Z.

/**
 * Constructor options of the Hub runner.
 */
export interface HubHarnessRunnerOptions {
    /** Resolves the Hub base URL a run is sent to: the manifest's g4Server, or the extension's default. */
    getHubUrl: () => string;

    /** Logger for the run lifecycle. */
    logger: Logger;
}

/**
 * What a Hub run can record with, as the Hub lists it.
 */
export interface HubRecorderChoices {
    /** Why the list is empty when reading the Hub failed; empty otherwise. */
    issue: string;

    /** The recorders registered on the Hub. */
    recorders: HubRecorderChoice[];
}

/**
 * Inputs of {@link G4HubHarnessRunner.resetRun}.
 */
interface ResetRunOptions {
    /** Aborts the run's request and stream. */
    abortController: AbortController;

    /** The Hub base URL the run is sent to. */
    hubUrl: string;

    /** Receives the run's events. */
    onEvent: (event: HarnessRunEvent) => void;

    /** The run request. */
    request: HarnessRunRequest;
}
