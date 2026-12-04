/*
 * The local runner of autonomous runs: starts the harness on this machine, follows its output and the recorder
 * helper's scenario ledger, and reports the run through the shared run contract.
 *
 * RESOURCES:
 * Run contract: g4-harness-run-contract.ts (mirror of the Hub's HarnessModels.cs)
 * Local working files in the run folder: brief.md, recording-request.json, g4-recorder.ps1, ledger.json,
 * harness-output.jsonl, stderr.log; the helper saves each flow to scenarios/<nn-name>/flow.json
 */
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

import { randomUUID } from 'node:crypto';

import { G4RecordingsClient } from '../clients/g4-recordings-client';

import { Utilities } from '../extensions/utilities';

import {
    G4AutonomousBrief,
    RECORDER_HELPER_FILE_NAME
} from './g4-autonomous-brief';
import {
    FINAL_MESSAGE_FILE_NAME,
    G4AutonomousHarness
} from './g4-autonomous-harness';
import { G4AutonomousProcess } from './g4-autonomous-process';
import { G4AutonomousSettings } from './g4-autonomous-settings';
import { G4BrandingService } from './g4-branding-service';
import { G4HarnessRunContract } from './g4-harness-run-contract';
import { G4RecordedEventsFilter } from './g4-recorded-events-filter';
import { G4RecorderSandboxService } from './g4-recorder-sandbox-service';
import { G4RecorderSelfIdentityService } from './g4-recorder-self-identity-service';
import { G4RecordingService } from './g4-recording-service';
import { G4ServiceHealth } from './g4-service-health';

import type { RecordingJob } from '../clients/g4-recordings-client';

import type { Logger } from '../logging/logger';

import type {
    AutonomousAgentEvent,
    AutonomousAgentInventory
} from './g4-autonomous-harness';
import type {
    HarnessFlow,
    HarnessRequestCheckOptions,
    HarnessRunEvent,
    HarnessRunEventKind,
    HarnessRunner,
    HarnessRunRequest,
    HarnessRunResult,
    HarnessRunStartOptions,
    HarnessRunStatus
} from './g4-harness-run-contract';
import type { RecorderEventFilter } from './g4-recorded-events-filter';
import type { RecorderOptions } from './g4-recording-service';

// Environment variable that hands the G4 authentication to the recorder helper without writing it to disk.
const AUTHENTICATION_VARIABLE = 'G4_AUTONOMOUS_AUTHENTICATION';

// A byte order mark at the start of a file, which JSON.parse refuses. Linear: one anchored character.
const BYTE_ORDER_MARK_PATTERN = /^﻿/;

// Fallback G4 Hub endpoint when the manifest names no g4Server, matching the rest of the extension.
const DEFAULT_HUB_URL = 'http://localhost:9944';

// Window-title fragment of the VS Code Extension Development Host, excluded when its process ids are unknown.
const DEVELOPMENT_HOST_TITLE = 'Extension Development Host';

// Most errors kept for the run result; a tool that fails in a loop cannot grow the result without bound.
const ERROR_HISTORY_LIMIT = 50;

// The leading number of a scenario folder ("scenarios/03-login"). Linear: one anchored digit run.
const FOLDER_NUMBER_PATTERN = /^scenarios\/(\d+)-/;

// File the agent's raw output is kept in, line for line; events.jsonl holds the run's contract events.
const HARNESS_OUTPUT_FILE_NAME = 'harness-output.jsonl';

// File the recorder helper keeps its scenario ledger in.
const LEDGER_FILE_NAME = 'ledger.json';

// How often the scenario ledger is read for changes while the agent runs.
const LEDGER_POLL_MILLISECONDS = 1000;

// Milliseconds in a minute, for the run's time limit.
const MILLISECONDS_PER_MINUTE = 60 * 1000;

// Recording states of a ledger scenario whose recording ended.
const STOPPED_RECORDING_STATES = new Set(['aborted', 'empty', 'failed', 'saved']);

// Most recent standard error lines kept to explain a failed run.
const STDERR_TAIL_LIMIT = 20;

/**
 * Runs one autonomous run on this machine at a time and reports it through the shared run contract.
 *
 * @remarks
 * The agent owns the recordings: it plans, starts, and stops a recording per scenario through the helper script in
 * the run folder, and the helper keeps the scenario ledger. This runner never records. It checks the request with
 * the Hub's rules, prepares the run folder (the recording request with the named recorders and this VS Code
 * excluded, the helper, an empty ledger, and the brief), starts the harness with the request's environment, and
 * turns the agent's output into contract events. A recording the ledger shows as stopped becomes a `flow` event.
 * Only when the agent has ended does the runner touch the ledger itself: a recording the agent left open is stopped
 * through the Hub so no recorder stays reserved. The result's flows are built from the ledger, with each flow read
 * from its scenario's flow.json. The G4 authentication reaches the helper only through the process environment.
 */
export class G4AutonomousLocalRunner implements HarnessRunner {
    /** The errors the agent reported, oldest first, at most {@link ERROR_HISTORY_LIMIT}. */
    private _errors: string[] = [];

    /** Whether the agent's start was already reported, so it is shown once. */
    private _isAgentReady = false;

    /** Whether a run is being prepared or runs, so a second start is refused. */
    private _isBusy = false;

    /** Whether a stop was requested, so the run ends as stopped rather than failed. */
    private _isStopRequested = false;

    /** Whether the run hit its time limit, so it ends as timed out. */
    private _isTimedOut = false;

    /** The last error the agent reported, used to explain a failed run. */
    private _lastErrorText = '';

    /** The final `result` event of the run, when the harness printed one. */
    private _lastResultEvent: AutonomousAgentEvent | undefined;

    /** The ledger text last read, so only real changes are read again. */
    private _ledgerText = '';

    /** Timer that reads the ledger while the agent runs. */
    private _ledgerTimer: NodeJS.Timeout | undefined;

    /** Logger for the run's lifecycle; never receives the prompt text or the authentication. */
    private readonly _logger: Logger;

    /** Receives the run's events; set by the run's start. */
    private _onEvent: ((event: HarnessRunEvent) => void) | undefined;

    /** The running agent process. */
    private _process: G4AutonomousProcess | undefined;

    /** The shared recording service, read to refuse a run while a manual recording is open. */
    private readonly _recordingService: G4RecordingService;

    /** The run request. */
    private _request: HarnessRunRequest | undefined;

    /** The run folder. */
    private _runFolder = '';

    /** The run id, generated when the run is accepted. */
    private _runId = '';

    /** When the run was accepted, in milliseconds since the epoch. */
    private _startedAt = 0;

    /** The last standard error lines of the agent. */
    private _stderrTail: string[] = [];

    /** The recordings already reported as stopped, by session id and stop time. */
    private readonly _stoppedRecordings = new Set<string>();

    /** Timer that stops the agent at the time limit. */
    private _timeoutTimer: NodeJS.Timeout | undefined;

    /**
     * Creates the local runner.
     *
     * @param options - The logger and the shared recording service.
     */
    constructor(options: AutonomousLocalRunnerOptions) {
        this._logger = options.logger;
        this._recordingService = options.recordingService;
    }

    /**
     * Reads a scenario ledger written by the recorder helper.
     *
     * @remarks
     * Compute-only. The helper writes the ledger atomically, but an agent can still edit it, so every field is
     * narrowed and a ledger that is not valid JSON yields no scenarios.
     *
     * @param ledgerText - The ledger file text.
     * @returns The scenarios, in ledger order.
     */
    public static convertFromLedgerText(ledgerText: string): LedgerScenario[] {
        // A ledger that cannot be read has no scenarios.
        let ledger: any;

        try {
            ledger = JSON.parse(ledgerText.replace(BYTE_ORDER_MARK_PATTERN, ''));
        } catch {
            return [];
        }

        const entries: unknown[] = Array.isArray(ledger?.scenarios) ? ledger.scenarios : [];
        const getText = (value: unknown): string => (typeof value === 'string' ? value : '');

        // Narrow every field, so a hand-edited ledger cannot put objects into the result.
        return entries
            .filter((entry): entry is Record<string, unknown> => {
                const isObjectEntry = entry !== null && typeof entry === 'object';

                return isObjectEntry;
            })
            .map((entry, position) => {
                // A missing or non-numeric number falls back to the scenario's position and to no actions.
                const indexValue = Number(entry.index);
                const ruleCountValue = Number(entry.ruleCount);
                const index = Number.isFinite(indexValue)
                    ? indexValue
                    : position + 1;
                const ruleCount = Number.isFinite(ruleCountValue)
                    ? ruleCountValue
                    : 0;

                return {
                    error: getText(entry.error),
                    flowPath: getText(entry.flowPath),
                    folder: getText(entry.folder),
                    index,
                    name: getText(entry.name),
                    note: getText(entry.note),
                    recording: getText(entry.recording) || 'planned',
                    result: getText(entry.result) || 'pending',
                    ruleCount,
                    sessionId: getText(entry.sessionId),
                    startedAt: getText(entry.startedAt),
                    stoppedAt: getText(entry.stoppedAt)
                };
            });
    }

    /**
     * Builds the run result's flows from the scenario ledger.
     *
     * @remarks
     * Compute-only over the flow texts the caller read. Every scenario that was recorded (it has a folder and a
     * recording id) gives one flow, in folder order, which is the order of their first recordings: the helper numbers
     * a folder when its scenario first records, so the run folder's scenario folders match the result. A scenario the
     * agent only planned is left out. The flow is the scenario's parsed flow.json, or null when the recording saved
     * none (empty, failed, or aborted). The name, verdict, and note come from the ledger; a verdict not given yet is
     * empty, as in the Hub's flows.
     *
     * @param options - The ledger scenarios, the recorder name, and the flow texts by flow path.
     * @returns The flows.
     */
    public static convertToFlows(options: LedgerFlowsOptions): HarnessFlow[] {
        const { flowTexts, recorderName, scenarios } = options;

        // Reads the number a folder starts with; a folder without one sorts last.
        const getFolderNumber = (scenario: LedgerScenario): number => {
            const match = FOLDER_NUMBER_PATTERN.exec(scenario.folder);

            return match
                ? Number(match[1])
                : Number.MAX_SAFE_INTEGER;
        };

        // Parses a saved flow; a flow that cannot be read is reported as no flow rather than failing the result.
        const readFlow = (scenario: LedgerScenario): unknown => {
            const flowText = scenario.flowPath.length > 0
                ? flowTexts[scenario.flowPath] ?? ''
                : '';

            try {
                return flowText.length > 0
                    ? JSON.parse(flowText.replace(BYTE_ORDER_MARK_PATTERN, ''))
                    : null;
            } catch {
                return null;
            }
        };

        // Keep the recorded scenarios in folder order, then describe each as one flow.
        return scenarios
            .filter((scenario) => scenario.folder.length > 0 && scenario.sessionId.length > 0)
            .sort((left, right) => getFolderNumber(left) - getFolderNumber(right) || left.index - right.index)
            .map((scenario) => ({
                flow: readFlow(scenario),
                name: scenario.name,
                note: scenario.note,
                recorder: recorderName,
                recordingId: scenario.sessionId,
                result: scenario.result === 'pending'
                    ? ''
                    : scenario.result
            }));
    }

    /**
     * Starts a run on this machine.
     *
     * @remarks
     * Refuses, before anything is written, what cannot run: a second run, a manual recording, a request the Hub's
     * rules refuse (checked against this machine's recorders and files), and a Hub that does not answer. An accepted
     * run opens its folder, reports `run`, prepares the folder, and starts the harness; a failure from then on ends
     * the run with a failed `completed` event.
     *
     * @param options - The request and the run service's callbacks.
     * @returns An empty string when the run started, or why it did not.
     */
    public async start(options: HarnessRunStartOptions): Promise<string> {
        const { onEvent, openRunFolder, request } = options;

        // One run at a time, and never next to a manual recording: both hold the same recorders.
        if (this._isBusy) {
            return 'An autonomous run is already running.';
        }

        if (this._recordingService.isRecording) {
            return 'A manual recording is running. Stop it before starting an autonomous run.';
        }

        // Check the request with the Hub's rules, against the recorders of this project and the files of this machine.
        const manifestRecorders = Utilities.resolveEventsCaptureOptions();
        const checkOptions = G4AutonomousLocalRunner.newCheckOptions(manifestRecorders.map((recorder) => G4AutonomousSettings.getRecorderName(recorder)));
        const requestIssue = G4HarnessRunContract.getRequestIssue(request, checkOptions);

        if (requestIssue.length > 0) {
            return requestIssue;
        }

        // The Hub runs every recording the agent starts, so it must answer before the agent begins.
        const hubUrl = Utilities.getG4Endpoint() || DEFAULT_HUB_URL;
        const isHubAlive = await G4ServiceHealth.testPing(hubUrl);

        if (!isHubAlive) {
            return G4BrandingService.getText(`The {hub} does not answer at ${hubUrl}. Start the Hub, then start the run again.`);
        }

        // The run is accepted: hold the runner, open the folder, and name the run.
        const recorders = G4AutonomousLocalRunner.getRecorders(request.recorders, manifestRecorders);
        const executablePath = G4HarnessRunContract.getExecutablePath(request.harness, checkOptions);

        this._isBusy = true;
        this.resetRun(request, onEvent);

        try {
            this._runFolder = await openRunFolder();
        } catch (error: unknown) {
            this._isBusy = false;

            return `The run did not start: ${Utilities.resolveErrorMessage(error)}`;
        }

        this.sendEvent('run', `Run ${this._runId} started with harness '${request.harness.type}' on this machine.`);

        try {
            // Start sandboxed recorder apps when the manifest asks for it, as a manual recording does; a session that
            // records nothing has no recorders, so nothing starts.
            const manifest = Utilities.getManifest();
            const isSandboxRequested = manifest?.settings?.recorderSettings?.useSandbox === true && recorders.length > 0;
            const sandboxRecorders = isSandboxRequested
                ? recorders
                : [];

            await G4RecorderSandboxService.startFromOptionsWhenRequired({
                recorders: sandboxRecorders,
                sandboxPath: manifest?.sandbox
            });

            // Write the run folder, then start the agent.
            await this.writeRunFolder({ hubUrl, recorders });
            this.startAgent(executablePath);
        } catch (error: unknown) {
            // A run that could not start ends as failed, with the reason in its result.
            const reason = `The run could not start: ${Utilities.resolveErrorMessage(error)}`;

            this._logger.error(`Autonomous run: ${reason}`);
            await this.finishRun(null, reason);
        }

        return '';
    }

    /**
     * Stops the running agent; the run then ends like any other, with its `completed` event.
     *
     * @remarks
     * Ends the agent's whole process tree; closing the run stops a recording the agent left open.
     *
     * @returns A promise that resolves once the agent has ended.
     */
    public async stop(): Promise<void> {
        // Only a running agent can be stopped.
        if (!this._process) {
            return;
        }

        // Remember that the run was stopped, then end the agent.
        this._isStopRequested = true;
        this._logger.information('Autonomous run: stopping the agent at the user\'s request.');

        await this._process.stop();
    }

    /**
     * Turns one agent event into run events.
     *
     * @param event - The agent event.
     */
    private addAgentEvent(event: AutonomousAgentEvent): void {
        // The session is reported once it is named; a harness without an inventory is announced on its first session.
        if (event.kind === 'session') {
            if (event.text.length > 0) {
                this.sendEvent('session', event.text);
            }

            const isUnreportedStart = !this._isAgentReady && this._request?.harness.type !== 'claude';

            if (isUnreportedStart) {
                this.addAgentReadyEvent(undefined);
            }

            return;
        }

        // The agent's start is reported once.
        if (event.kind === 'ready') {
            this.addAgentReadyEvent(event.inventory, event.text);
            return;
        }

        // Remember the result and the errors; they explain how the run ended.
        if (event.kind === 'result') {
            this._lastResultEvent = event;
        }

        if (event.kind === 'error') {
            this.addError(event.text);
        }

        // An event without text has nothing to show.
        if (event.text.length > 0) {
            this.sendEvent(event.kind, event.text);
        }
    }

    /**
     * Reports the agent's start once: what it started with, or that its harness reports nothing.
     *
     * @remarks
     * Claude Code reports its tools, skills, and tool servers; that line is shown as it is, a tool server that did not
     * connect included. A harness without an inventory (Codex, Hermes, OpenCode) is only announced; Hermes names its
     * model in its start event, so that line is kept in the announcement.
     *
     * @param inventory - What the agent reported, or undefined when its harness reports nothing.
     * @param readyText - The line the harness's own start event carries; empty when it carries none.
     */
    private addAgentReadyEvent(inventory: AutonomousAgentInventory | undefined, readyText = ''): void {
        // Report the start only once, even when a harness repeats its first event.
        if (this._isAgentReady) {
            return;
        }

        this._isAgentReady = true;

        // Show what the agent got, or announce a harness that does not say.
        const announcementText = readyText.length > 0
            ? readyText
            : 'Agent ready.';
        const text = inventory
            ? G4AutonomousHarness.getInventoryText(inventory)
            : `${announcementText} This harness does not report its tools.`;

        this.sendEvent('ready', text);
    }

    /**
     * Keeps one error for the run result, bounded, and remembers it as the latest.
     *
     * @param text - The error text.
     */
    private addError(text: string): void {
        // An empty error explains nothing.
        if (text.length === 0) {
            return;
        }

        this._lastErrorText = text;
        this._errors.push(text);
        this._errors.splice(0, Math.max(0, this._errors.length - ERROR_HISTORY_LIMIT));
    }

    /**
     * Stops every recording the agent left open, saves what it recorded, and marks those scenarios aborted.
     *
     * @remarks
     * Runs only after the agent has ended, so the ledger has no other writer. A recording that cannot be stopped
     * (the Hub lost the session) is marked aborted with the Hub's reason.
     *
     * @param hubUrl - The G4 Hub base URL.
     */
    private async closeOpenRecordings(hubUrl: string): Promise<void> {
        // Read the latest ledger; the agent cannot change it any more.
        const runFolder = this._runFolder;
        const ledgerPath = path.join(runFolder, LEDGER_FILE_NAME);
        const ledgerText = await fsPromises.readFile(ledgerPath, 'utf8').catch(() => '');
        const scenarios = G4AutonomousLocalRunner.convertFromLedgerText(ledgerText);
        const openScenarios = scenarios.filter((scenario) => {
            const isOpenScenario = scenario.recording === 'recording' && scenario.sessionId.length > 0;

            return isOpenScenario;
        });

        if (openScenarios.length === 0) {
            return;
        }

        // Stop each open recording and keep what it captured, without the actions its recorders exclude; the
        // exclusions come from the run's recording request, the same source the recorder helper reads.
        const client = new G4RecordingsClient(hubUrl);
        const eventFilters = await G4AutonomousLocalRunner.readRecorderEventFilters(runFolder);
        const isAnyExclusion = eventFilters.some((eventFilter) => {
            const isExcludingContent = eventFilter.excludeEvents.length > 0 || eventFilter.excludeDomContext;

            return isExcludingContent;
        });

        for (const scenario of openScenarios) {
            scenario.recording = 'aborted';
            scenario.stoppedAt = new Date().toISOString();
            scenario.error = 'The run ended while this scenario was recording; the extension stopped the recording.';

            try {
                const automation = await client.stopRecording(scenario.sessionId);

                // Only a flow that a recorder filters needs the job map, so an unfiltered run asks the Hub nothing more.
                const isFlowFiltered = automation !== undefined && isAnyExclusion;

                if (isFlowFiltered) {
                    // The job map arrives with the stopped status and tells which jobs each recorder produced; a
                    // status that cannot be read only skips the filter, so the stopped flow is still saved.
                    let jobs: RecordingJob[] = [];

                    try {
                        jobs = (await client.getStatus(scenario.sessionId)).jobs ?? [];
                    } catch (error: unknown) {
                        const reason = Utilities.resolveErrorMessage(error);

                        this._logger.warning(`Autonomous run: the excluded events were not applied to scenario "${scenario.name}": ${reason}`);
                    }

                    const filterOptions = { automation, jobs, recorders: eventFilters };

                    G4RecordedEventsFilter.removeExcludedRules(filterOptions);
                    G4RecordedEventsFilter.removeDomContext(filterOptions);
                }

                if (automation !== undefined) {
                    // Save the flow where the helper saves it.
                    const flowFolder = path.join(runFolder, scenario.folder);

                    await fsPromises.mkdir(flowFolder, { recursive: true });
                    await fsPromises.writeFile(path.join(flowFolder, 'flow.json'), `${JSON.stringify(automation, null, 2)}\n`, 'utf8');
                    scenario.flowPath = `${scenario.folder}/flow.json`;
                }
            } catch (error: unknown) {
                scenario.error = `The run ended while this scenario was recording, and the recording could not be stopped: ${Utilities.resolveErrorMessage(error)}`;
            }

            this._logger.warning(`Autonomous run: closed the open recording of scenario "${scenario.name}".`);
        }

        // Write the ledger back in the helper's shape.
        await G4AutonomousLocalRunner.writeJsonFile(ledgerPath, { scenarios, version: 1 });
    }

    /**
     * Ends the run: stops its timers, closes open recordings, builds the result, and reports `completed`.
     *
     * @param exitCode - The agent's exit code, or null when it was killed or never started.
     * @param startFailure - Why the run could not start; empty when the agent ran.
     */
    private async finishRun(exitCode: number | null, startFailure = ''): Promise<void> {
        // Stop following the agent.
        clearInterval(this._ledgerTimer);
        clearTimeout(this._timeoutTimer);
        this._ledgerTimer = undefined;
        this._timeoutTimer = undefined;
        this._process = undefined;

        // Close recordings the agent left open, then read the final ledger; a session that records nothing has neither.
        const request = this._request as HarnessRunRequest;
        const isRecording = request.recorders.length > 0;
        const isRecordingFinished = startFailure.length === 0 && isRecording;

        if (isRecordingFinished) {
            await this.closeOpenRecordings(Utilities.getG4Endpoint() || DEFAULT_HUB_URL).catch((error: unknown) => {
                this._logger.error(`Autonomous run: could not close open recordings: ${Utilities.resolveErrorMessage(error)}`);
            });
            await this.readLedger();
        }

        // Decide the status, and end a failed run's errors with the reason that explains it best.
        const status = this.getStatus(exitCode, startFailure);

        if (status === 'failed') {
            const reason = startFailure || this.getFailureReason(exitCode);

            if (this._errors.at(-1) !== reason) {
                this.addError(reason);
            }
        }

        // Build the result from the ledger and the agent's answer, then report the end of the run.
        const result: HarnessRunResult = {
            durationMilliseconds: Date.now() - this._startedAt,
            errors: [...this._errors],
            exitCode,
            finalMessage: await this.readFinalMessage(),
            flows: isRecording
                ? await this.readFlows()
                : [],
            harness: request.harness.type,
            runId: this._runId,
            status
        };

        this._isBusy = false;
        this.sendEvent('completed', `Run ${this._runId} ended: ${status}.`, result);
    }

    /**
     * Explains why the agent failed, from the most to the least specific source.
     *
     * @param exitCode - The agent's exit code, or null.
     * @returns The agent's own error, its last error event, its last standard error line, or the exit code.
     */
    private getFailureReason(exitCode: number | null): string {
        // The harness's own failed result says the most.
        const resultEvent = this._lastResultEvent;
        const isResultError = resultEvent?.isError === true && resultEvent.text.length > 0;

        if (isResultError) {
            return resultEvent.text;
        }

        // Then the last error the agent reported, then the last line it wrote to standard error.
        if (this._lastErrorText.length > 0) {
            return this._lastErrorText;
        }

        const lastStderrLine = this._stderrTail.at(-1) ?? '';

        if (lastStderrLine.length > 0) {
            return lastStderrLine;
        }

        // Without any message, the exit code is all there is.
        const exitCodeText = exitCode === null
            ? 'none'
            : `${exitCode}`;

        return `the agent exited with code ${exitCodeText}`;
    }

    /**
     * Words the `flow` event of a stopped recording.
     *
     * @param scenario - The ledger scenario whose recording stopped.
     * @returns The event text.
     */
    private static getFlowEventText(scenario: LedgerScenario): string {
        // A saved flow counts its actions; any other end says why there is no flow.
        if (scenario.flowPath.length > 0) {
            return `Scenario '${scenario.name}' stopped: ${scenario.ruleCount} actions saved (recording ${scenario.sessionId}).`;
        }

        const reasonText = scenario.error.length > 0
            ? scenario.error
            : 'the recording captured no actions.';

        return `Scenario '${scenario.name}' stopped without a flow (recording ${scenario.sessionId}): ${reasonText}`;
    }

    /**
     * Finds the manifest recorders a request names, in request order.
     *
     * @remarks
     * Compute-only. Names are compared without regard to case, as the request check compares them; when two
     * recorders share a name, the first one in the manifest is used.
     *
     * @param names - The recorder names of the request.
     * @param manifestRecorders - The recorders of the manifest.
     * @returns The named recorders.
     */
    private static getRecorders(names: string[], manifestRecorders: RecorderOptions[]): RecorderOptions[] {
        return names
            .map((name) => manifestRecorders.find((recorder) => G4AutonomousSettings.getRecorderName(recorder).toLowerCase() === name.toLowerCase()))
            .filter((recorder): recorder is RecorderOptions => recorder !== undefined);
    }

    /**
     * Decides how the run ended.
     *
     * @param exitCode - The agent's exit code, or null.
     * @param startFailure - Why the run could not start; empty when the agent ran.
     * @returns The status.
     */
    private getStatus(exitCode: number | null, startFailure: string): HarnessRunStatus {
        // A run that could not start failed whatever the agent's exit code.
        if (startFailure.length > 0) {
            return 'failed';
        }

        if (this._isTimedOut) {
            return 'timedOut';
        }

        if (this._isStopRequested) {
            return 'stopped';
        }

        const isCompleted = exitCode === 0 && this._lastResultEvent?.isError !== true;

        return isCompleted
            ? 'completed'
            : 'failed';
    }

    /**
     * Builds the request check of this machine: the project's recorders and the files and PATH of this machine.
     *
     * @remarks
     * Reads the process environment only. Windows tries a bare name with each PATHEXT extension, as the Hub does.
     *
     * @param recorderNames - The names of the manifest recorders.
     * @returns The check options.
     */
    private static newCheckOptions(recorderNames: string[]): HarnessRequestCheckOptions {
        // Split the PATH, and the executable extensions on Windows only.
        const searchFolders = (process.env.PATH ?? '')
            .split(path.delimiter)
            .map((folder) => folder.trim().replaceAll('"', ''))
            .filter((folder) => folder.length > 0);
        const searchExtensions = process.platform === 'win32'
            ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((extension) => extension.trim()).filter((extension) => extension.length > 0)
            : [];

        return {
            placeText: 'this machine',
            recorderNames,
            searchExtensions,
            searchFolders,
            testFile: (filePath) => fs.existsSync(filePath) && fs.statSync(filePath).isFile()
        };
    }

    /**
     * Reads the agent's final answer: the harness's result text, or the file Codex writes itself.
     *
     * @returns The answer; empty when the agent gave none.
     */
    private async readFinalMessage(): Promise<string> {
        // A harness that printed its answer in its result event gives it there.
        const resultText = this._lastResultEvent?.fullText ?? '';

        if (resultText.length > 0) {
            return resultText;
        }

        // Codex writes its answer into the run folder instead; a missing file means no answer.
        const fileText = await fsPromises.readFile(path.join(this._runFolder, FINAL_MESSAGE_FILE_NAME), 'utf8').catch(() => '');

        return fileText.trim();
    }

    /**
     * Reads the result's flows: the final ledger and the flow.json of every recorded scenario.
     *
     * @remarks
     * Every flow path is resolved inside the run folder; a path the ledger points outside it is not read.
     *
     * @returns The flows, in folder order.
     */
    private async readFlows(): Promise<HarnessFlow[]> {
        // Read the final ledger.
        const runFolder = this._runFolder;
        const ledgerText = await fsPromises.readFile(path.join(runFolder, LEDGER_FILE_NAME), 'utf8').catch(() => '');
        const scenarios = G4AutonomousLocalRunner.convertFromLedgerText(ledgerText);
        const flowTexts: Record<string, string> = {};

        // Read each saved flow that stays inside the run folder.
        for (const scenario of scenarios.filter((candidate) => candidate.flowPath.length > 0)) {
            const flowPath = path.resolve(runFolder, scenario.flowPath);
            const relativePath = path.relative(runFolder, flowPath);
            const isInsideRunFolder = relativePath.length > 0 && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);

            if (isInsideRunFolder) {
                flowTexts[scenario.flowPath] = await fsPromises.readFile(flowPath, 'utf8').catch(() => '');
            }
        }

        // Name the recorder only when the run recorded with one; every recording of a run uses all its recorders.
        const request = this._request as HarnessRunRequest;
        const recorderName = request.recorders.length === 1
            ? request.recorders[0]
            : '';

        return G4AutonomousLocalRunner.convertToFlows({ flowTexts, recorderName, scenarios });
    }

    /**
     * Reads the scenario ledger and reports each recording that stopped since the last read as a `flow` event.
     */
    private async readLedger(): Promise<void> {
        // Read the ledger; a file that is being replaced reads as empty and is tried again next time.
        const ledgerText = await fsPromises.readFile(path.join(this._runFolder, LEDGER_FILE_NAME), 'utf8').catch(() => '');
        const isLedgerUnchanged = ledgerText.length === 0 || ledgerText === this._ledgerText;

        if (isLedgerUnchanged) {
            return;
        }

        this._ledgerText = ledgerText;

        // Report every recording that ended and was not reported yet: saved, empty, aborted, or lost.
        for (const scenario of G4AutonomousLocalRunner.convertFromLedgerText(ledgerText)) {
            const recordingKey = `${scenario.sessionId}|${scenario.stoppedAt}`;
            const isNewStop = scenario.sessionId.length > 0
                && scenario.stoppedAt.length > 0
                && STOPPED_RECORDING_STATES.has(scenario.recording)
                && !this._stoppedRecordings.has(recordingKey);

            if (!isNewStop) {
                continue;
            }

            this._stoppedRecordings.add(recordingKey);
            this.sendEvent('flow', G4AutonomousLocalRunner.getFlowEventText(scenario));
        }
    }

    /**
     * Reads the recorders' excluded events from the run's recording request.
     *
     * @remarks
     * Reads the run folder only and changes no state. The request file is the run's single source for the
     * exclusions, shared with the recorder helper, so the extension filters a flow it saves itself exactly as the
     * helper does. A missing or unreadable file excludes nothing, so a closing run never loses a flow over its
     * filters.
     *
     * @param runFolder - The run folder.
     * @returns The recorders with their exclusions; empty when the file has none.
     */
    private static async readRecorderEventFilters(runFolder: string): Promise<RecorderEventFilter[]> {
        // Read the request the run folder was prepared with; a missing file yields no filters.
        const requestPath = path.join(runFolder, 'recording-request.json');
        const requestText = await fsPromises.readFile(requestPath, 'utf8').catch(() => '');
        let requestFile: any;

        try {
            requestFile = JSON.parse(requestText.replace(BYTE_ORDER_MARK_PATTERN, ''));
        } catch {
            return [];
        }

        // Keep only entries with a text endpoint, normalizing their exclusions like the manifest's.
        const entries: any[] = Array.isArray(requestFile?.recorderEventFilters)
            ? requestFile.recorderEventFilters
            : [];
        const filters: RecorderEventFilter[] = [];

        for (const entry of entries) {
            const baseUrl = entry?.baseUrl;

            if (typeof baseUrl !== 'string') {
                continue;
            }

            // A request written before the DOM context setting existed leaves the context out, like a manifest
            // without the setting does.
            filters.push({
                baseUrl,
                excludeDomContext: entry.excludeDomContext !== false,
                excludeEvents: G4RecordedEventsFilter.convertToEventExclusions(entry.excludeEvents)
            });
        }

        return filters;
    }

    /**
     * Clears what the previous run left behind and takes the new run's request and event receiver.
     *
     * @param request - The run request.
     * @param onEvent - Receives the run's events.
     */
    private resetRun(request: HarnessRunRequest, onEvent: (event: HarnessRunEvent) => void): void {
        this._errors = [];
        this._isAgentReady = false;
        this._isStopRequested = false;
        this._isTimedOut = false;
        this._lastErrorText = '';
        this._lastResultEvent = undefined;
        this._ledgerText = '';
        this._onEvent = onEvent;
        this._request = request;
        this._runFolder = '';
        this._runId = randomUUID();
        this._startedAt = Date.now();
        this._stderrTail = [];
        this._stoppedRecordings.clear();
    }

    /**
     * Reports one run event to the run service.
     *
     * @param kind - What the event reports.
     * @param text - The event text.
     * @param result - The run result; only for the `completed` event.
     */
    private sendEvent(kind: HarnessRunEventKind, text: string, result?: HarnessRunResult): void {
        // Only the completed event carries the result.
        const event: HarnessRunEvent = result
            ? { kind, result, runId: this._runId, text }
            : { kind, runId: this._runId, text };

        this._onEvent?.(event);
    }

    /**
     * Starts the harness with the brief and follows it until it ends.
     *
     * @remarks
     * The process gets this machine's environment, the harness's own environment values, and the run's variables;
     * the G4 authentication travels only there, for the helper. Output lines go to `harness-output.jsonl` unchanged
     * and become run events; standard error goes to `stderr.log`. The ledger is read every second, and the time
     * limit is armed when the request has one. When the process ends, {@link finishRun} closes the run.
     *
     * @param executablePath - The resolved harness program.
     */
    private startAgent(executablePath: string): void {
        const request = this._request as HarnessRunRequest;
        const { harness } = request;
        const runFolder = this._runFolder;

        // Build the command line and the environment; the authentication travels only in the environment.
        const argumentsList = G4AutonomousHarness.getArguments({
            effort: harness.effort,
            extraArguments: harness.arguments,
            model: harness.model,
            runFolder,
            type: harness.type
        });
        const authenticationVariables: NodeJS.ProcessEnv = request.recorders.length > 0
            ? { [AUTHENTICATION_VARIABLE]: JSON.stringify(request.recording?.authentication ?? { token: '' }) }
            : {};
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            ...harness.environment,
            ...authenticationVariables,
            G4_AUTONOMOUS_RUN_FOLDER: runFolder
        };

        // Refuse an argument a launcher cannot pass on before any file is opened.
        G4AutonomousProcess.getInvocation(executablePath, argumentsList);

        // Keep the raw output and the error output next to the flows.
        const outputStream = fs.createWriteStream(path.join(runFolder, HARNESS_OUTPUT_FILE_NAME), { encoding: 'utf8' });
        const stderrStream = fs.createWriteStream(path.join(runFolder, 'stderr.log'), { encoding: 'utf8' });
        const agentProcess = new G4AutonomousProcess();

        // Flushes both output files, then closes the run with the agent's exit code.
        const onAgentExited = async (exitCode: number | null): Promise<void> => {
            await Promise.all([
                new Promise((resolve) => outputStream.end(resolve)),
                new Promise((resolve) => stderrStream.end(resolve))
            ]);
            await this.finishRun(exitCode);
        };

        this._process = agentProcess;

        agentProcess.start({
            argumentsList,
            environment,
            executable: executablePath,
            inputText: fs.readFileSync(path.join(runFolder, 'brief.md'), 'utf8'),
            onError: (message) => {
                this.addError(message);
                this._logger.error(`Autonomous run: ${message}`);
            },
            onErrorLine: (line) => {
                // Keep every error line on disk and the last few in memory to explain a failure.
                stderrStream.write(`${line}\n`);
                this._stderrTail.push(line);
                this._stderrTail.splice(0, Math.max(0, this._stderrTail.length - STDERR_TAIL_LIMIT));
            },
            onOutputLine: (line) => {
                // Keep the raw line on disk, then turn it into run events.
                outputStream.write(`${line}\n`);
                G4AutonomousHarness.convertFromOutputLine(harness.type, line).forEach((event) => this.addAgentEvent(event));
            },
            workingDirectory: runFolder
        });

        // Log where and how the agent runs, without the prompt or the environment values.
        const placeText = G4AutonomousSettings.testSandboxLauncher(executablePath)
            ? 'sandbox'
            : 'this machine';
        const modelText = harness.model || '(default)';
        const effortText = harness.effort || '(default)';

        this._logger.information(
            `Autonomous run started with ${harness.type} (${placeText}), model ${modelText}, effort ${effortText}, in ${runFolder}.`);

        // Follow the ledger while the agent runs; a session that records nothing writes none.
        if (request.recorders.length > 0) {
            this._ledgerTimer = setInterval(() => {
                void this.readLedger();
            }, LEDGER_POLL_MILLISECONDS);
        }

        // Arm the time limit only when the request has one, so a run without a limit goes on until it ends.
        if (request.timeoutMinutes > 0) {
            this.startTimeoutTimer(agentProcess, request.timeoutMinutes);
        }

        // Close the run when the agent ends, after its output streams are flushed.
        void agentProcess.exited.then(onAgentExited);
    }

    /**
     * Arms the run's time limit: when it is reached, the run is marked as timed out and the agent is stopped.
     *
     * @param agentProcess - The running agent.
     * @param timeoutMinutes - The limit, in minutes; capped by the form so the timer cannot overflow.
     */
    private startTimeoutTimer(agentProcess: G4AutonomousProcess, timeoutMinutes: number): void {
        this._timeoutTimer = setTimeout(() => {
            this._isTimedOut = true;
            this._logger.warning(`Autonomous run: the ${timeoutMinutes}-minute time limit was reached; stopping the agent.`);
            void agentProcess.stop();
        }, timeoutMinutes * MILLISECONDS_PER_MINUTE);
    }

    /**
     * Writes a value as indented JSON, through a temporary file so a reader never sees half of it.
     *
     * @param filePath - The target file.
     * @param value - The value.
     */
    private static async writeJsonFile(filePath: string, value: unknown): Promise<void> {
        const temporaryPath = `${filePath}.tmp`;

        await fsPromises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
        await fsPromises.rename(temporaryPath, filePath);
    }

    /**
     * Writes the files the agent starts from: the recording request, the helper, an empty ledger, and the brief. A
     * session that records nothing gets only the brief.
     *
     * @remarks
     * The recording request holds the named recorders in the shape the Hub reads (scripts left out, as for a manual
     * recording) and excludes this VS Code instance from recording. Next to the Hub request it keeps each recorder's
     * excluded events and DOM context setting (`recorderEventFilters`), which the helper and the extension apply to
     * the saved flows and which are never sent to the Hub. It never holds the authentication.
     *
     * @param options - The Hub URL and the named recorders.
     */
    private async writeRunFolder(options: WriteRunFolderOptions): Promise<void> {
        const { hubUrl, recorders } = options;
        const request = this._request as HarnessRunRequest;
        const runFolder = this._runFolder;
        const isRecording = recorders.length > 0;

        // Write the brief for the agent's mode; a session that records nothing needs nothing else to start.
        const brief = G4AutonomousBrief.getBriefText({
            isRecording,
            prompt: request.prompt,
            recorderNames: recorders.map((recorder) => `${G4AutonomousSettings.getRecorderName(recorder)} at ${recorder.baseUrl}`),
            runFolder
        });

        if (!isRecording) {
            await fsPromises.writeFile(path.join(runFolder, 'brief.md'), `${brief}\n`, 'utf8');
            return;
        }

        // Exclude this VS Code instance, so clicks on it never enter a flow.
        const selfProcessIds = await G4RecorderSelfIdentityService.getSelfProcessIds();
        const recordingRequest = {
            hubUrl,
            request: {
                excludedProcessIds: Array.from(selfProcessIds),
                excludedWindowTitles: [DEVELOPMENT_HOST_TITLE],
                // Use the manual start's conversion, so the helper posts the same body a manual start sends.
                recorders: recorders.map((recorder) => G4RecordingService.convertToRecorderSettings(recorder))
            },
            recorderEventFilters: recorders.map((recorder) => ({
                baseUrl: recorder.baseUrl,
                excludeDomContext: recorder.excludeDomContext,
                excludeEvents: recorder.excludeEvents
            }))
        };

        // Write the files the helper and the agent read.
        const helperSource = Utilities.getResourcePath(`resources.autonomous/${RECORDER_HELPER_FILE_NAME}`);

        await G4AutonomousLocalRunner.writeJsonFile(path.join(runFolder, 'recording-request.json'), recordingRequest);
        await fsPromises.copyFile(helperSource, path.join(runFolder, RECORDER_HELPER_FILE_NAME));
        await G4AutonomousLocalRunner.writeJsonFile(path.join(runFolder, LEDGER_FILE_NAME), { scenarios: [], version: 1 });
        await fsPromises.writeFile(path.join(runFolder, 'brief.md'), `${brief}\n`, 'utf8');
    }
}

// Compile-time contracts are kept after the executable code: interfaces come before type aliases, and within
// each group a declaration is followed by the contracts it depends on, otherwise the order is A-Z.

/**
 * Constructor options of the local runner.
 */
export interface AutonomousLocalRunnerOptions {
    /** Logger for the run lifecycle. */
    logger: Logger;

    /** The shared recording service. */
    recordingService: G4RecordingService;
}

/**
 * The inputs of {@link G4AutonomousLocalRunner.convertToFlows}.
 */
export interface LedgerFlowsOptions {
    /** The text of each saved flow, by its flow path; a missing path reads as no flow. */
    flowTexts: Record<string, string>;

    /** The recorder name the flows ran on; empty when the run recorded with several recorders. */
    recorderName: string;

    /** The ledger scenarios. */
    scenarios: LedgerScenario[];
}

/**
 * One scenario of the recorder helper's ledger.
 *
 * @remarks
 * The local runner's working state only; the run page and the run folder's shared files read the run result.
 */
export interface LedgerScenario {
    /** Why recording failed or was aborted; empty otherwise. */
    error: string;

    /** The saved flow, relative to the run folder; empty when none was saved. */
    flowPath: string;

    /** The scenario folder, relative to the run folder; empty until the scenario first records. */
    folder: string;

    /** The scenario number in plan order, from 1. */
    index: number;

    /** The scenario name the agent gave it. */
    name: string;

    /** The agent's note on the result. */
    note: string;

    /** The recording state: planned, recording, saved, empty, failed, or aborted. */
    recording: string;

    /** The agent's verdict: pending, passed, failed, or skipped. */
    result: string;

    /** The number of actions in the saved flow. */
    ruleCount: number;

    /** The Hub session of the latest recording; empty before the first start. */
    sessionId: string;

    /** When the latest recording started, as an ISO time. */
    startedAt: string;

    /** When the latest recording stopped, as an ISO time. */
    stoppedAt: string;
}

/**
 * Inputs of {@link G4AutonomousLocalRunner.writeRunFolder}.
 */
interface WriteRunFolderOptions {
    /** The G4 Hub base URL the helper calls. */
    hubUrl: string;

    /** The named recorders. */
    recorders: RecorderOptions[];
}
