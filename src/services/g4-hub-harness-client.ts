/*
 * Compute-only half of the Hub runner: the requests of the G4 Hub harnesses API, the reader of its run event
 * stream (Server-Sent Events), and the files a finished Hub run leaves in its local run folder.
 *
 * RESOURCES:
 * Hub harnesses routes: GET /api/v4/g4/harnesses, POST /api/v4/g4/harnesses/{name}/runs,
 * DELETE /api/v4/g4/harnesses/runs/{id}; recorders: GET /api/v4/g4/recorders (g4-services docs/rest-api)
 * Server-Sent Events: https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
 */
import { G4BrandingService } from './g4-branding-service';

import type { AutonomousAgentEventKind } from './g4-autonomous-harness';
import type {
    AutonomousRunOutcome,
    AutonomousScenario
} from './g4-autonomous-run-service';

// Route of the Hub harnesses API, appended to the Hub base URL.
const HARNESSES_ROUTE = '/api/v4/g4/harnesses';

// Route of the Hub recorder registry, appended to the Hub base URL.
const RECORDERS_ROUTE = '/api/v4/g4/recorders';

// Longest Hub text kept for a start failure, so a large HTML error page cannot flood the form.
const FAILURE_TEXT_LIMIT = 400;

// Longest recording id kept in a scenario folder name, so a path stays well under the Windows path limit.
const FOLDER_ID_LIMIT = 64;

// Folder name of a recording whose id holds nothing a folder name can keep.
const UNNAMED_RECORDING_FOLDER = 'recording';

// Characters a scenario folder name does not keep; each becomes a dash. Linear: one negated character class.
const UNSAFE_FOLDER_CHARACTER_PATTERN = /[^\w.-]/g;

// Field separator of a Server-Sent Events line, between the field name and its value.
const FIELD_SEPARATOR = ':';

// How each Hub event kind reaches the console; kinds left out (session, completed) carry run data, not a line.
const CONSOLE_KINDS: Record<string, AutonomousAgentEventKind> = {
    error: 'error',
    flow: 'result',
    ready: 'ready',
    result: 'result',
    run: 'ready',
    text: 'text',
    tool: 'tool'
};

// Run outcomes the Hub reports in a completed event's result.
const HUB_OUTCOMES = new Set<string>(['completed', 'failed', 'stopped', 'timedOut']);

// The first words of a refused start, by HTTP status; any other status gets a generic lead.
const START_FAILURE_LEADS: Record<number, string> = {
    400: 'The {hub} refused the run',
    404: 'The {hub} does not offer this harness',
    409: 'The recorder already serves another run'
};

/**
 * Reads the Hub's run event stream (`text/event-stream`) into run events, chunk by chunk.
 *
 * @remarks
 * Follows the Server-Sent Events interpretation rules: a line ends at CR, LF, or CRLF; `event` names the next
 * message, `data` lines are joined with a line feed, a line that starts with a colon is a comment, and a blank
 * line ends the message. A chunk may end anywhere (inside a line, between CR and LF, or inside a multi-byte
 * character that the caller's decoder holds back), so the reader keeps the unfinished line until the next
 * chunk. Owns only its own parse state; it does no I/O, so it is unit tested with hand-made chunks. A message
 * whose data is not a JSON object is skipped, since every Hub event is one.
 */
export class G4HubEventStreamReader {
    /** The text received but not yet ended by a line break. */
    private _buffer = '';

    /** The data lines of the message being read. */
    private _dataLines: string[] = [];

    /** The name given by the message's `event` line; empty when it has none. */
    private _eventName = '';

    /**
     * Reads one chunk of the stream and returns the events it completed.
     *
     * @remarks
     * A CR at the very end of the chunk is held back, because an LF in the next chunk belongs to it.
     *
     * @param chunk - The decoded text of one chunk.
     * @returns The events whose closing blank line arrived in this chunk; often empty.
     */
    public addText(chunk: string): HubRunEvent[] {
        // Join the chunk to the unfinished line of the previous one.
        this._buffer += chunk;

        const events: HubRunEvent[] = [];
        let lineStart = 0;

        // Read every finished line; a CR at the end waits for the LF that may follow it.
        for (let position = 0; position < this._buffer.length; position++) {
            const character = this._buffer[position];
            const isLineFeed = character === '\n';
            const isCarriageReturn = character === '\r';

            if (!isLineFeed && !isCarriageReturn) {
                continue;
            }

            const isLastCharacter = position === this._buffer.length - 1;

            if (isCarriageReturn && isLastCharacter) {
                break;
            }

            // Apply the line, then skip the LF of a CRLF pair.
            const event = this.readLine(this._buffer.slice(lineStart, position));
            const isCarriageReturnLineFeed = isCarriageReturn && this._buffer[position + 1] === '\n';

            if (event) {
                events.push(event);
            }

            if (isCarriageReturnLineFeed) {
                position++;
            }

            lineStart = position + 1;
        }

        // Keep the unfinished line for the next chunk.
        this._buffer = this._buffer.slice(lineStart);

        return events;
    }

    /**
     * Ends the stream and returns the message it left unfinished.
     *
     * @remarks
     * The Hub ends every message with a blank line, so this normally returns nothing. A stream cut after the
     * last data line still yields that message, so a completed event is not lost to a missing blank line.
     *
     * @returns The last message, when one was left unfinished; otherwise an empty list.
     */
    public close(): HubRunEvent[] {
        // Read the unfinished line, then end the message the way a blank line ends it.
        const lastLine = this._buffer;

        this._buffer = '';

        const lineEvent = lastLine.length > 0
            ? this.readLine(lastLine)
            : undefined;
        const closingEvent = this.readLine('');

        return [lineEvent, closingEvent].filter((event): event is HubRunEvent => event !== undefined);
    }

    /**
     * Converts the data of one finished message into a run event.
     *
     * @remarks
     * Compute-only. The kind comes from the data and falls back to the message name; the result is read only from
     * a `completed` event. Text fields that are not text become empty.
     *
     * @param dataText - The joined data lines.
     * @param eventName - The message name.
     * @returns The event, or undefined when the data is not a JSON object.
     */
    private static convertToEvent(dataText: string, eventName: string): HubRunEvent | undefined {
        // Only a JSON object is a Hub event.
        let data: unknown;

        try {
            data = JSON.parse(dataText);
        } catch {
            return undefined;
        }

        const isObject = data !== null && typeof data === 'object' && !Array.isArray(data);

        if (!isObject) {
            return undefined;
        }

        // Narrow every field, so the console never receives an object as text.
        const fields = data as Record<string, unknown>;
        const kind = G4HubHarnessClient.convertToText(fields.kind) || eventName;
        const result = kind === 'completed'
            ? G4HubHarnessClient.convertFromRunResult(fields.result)
            : undefined;

        return {
            dataText,
            kind,
            result,
            runId: G4HubHarnessClient.convertToText(fields.runId),
            text: G4HubHarnessClient.convertToText(fields.text)
        };
    }

    /**
     * Applies one finished line to the message being read.
     *
     * @remarks
     * A blank line ends the message and returns its event; an `event` line names it, a `data` line adds to its
     * data, and comments and other fields (`id`, `retry`) are ignored. One space after the colon is not part of
     * the value.
     *
     * @param line - The line, without its line break.
     * @returns The event a blank line completed; otherwise undefined.
     */
    private readLine(line: string): HubRunEvent | undefined {
        // A blank line ends the message; a message without data dispatches nothing.
        if (line.length === 0) {
            const isMessageEmpty = this._dataLines.length === 0;
            const dataText = this._dataLines.join('\n');
            const eventName = this._eventName;

            this._dataLines = [];
            this._eventName = '';

            return isMessageEmpty
                ? undefined
                : G4HubEventStreamReader.convertToEvent(dataText, eventName);
        }

        // A line that starts with a colon is a comment, such as a keep-alive.
        if (line.startsWith(FIELD_SEPARATOR)) {
            return undefined;
        }

        // Split the field name from its value; a line without a colon is a field with an empty value.
        const separatorIndex = line.indexOf(FIELD_SEPARATOR);
        const isValuePresent = separatorIndex >= 0;
        const fieldName = isValuePresent
            ? line.slice(0, separatorIndex)
            : line;
        const rawValue = isValuePresent
            ? line.slice(separatorIndex + 1)
            : '';
        const value = rawValue.startsWith(' ')
            ? rawValue.slice(1)
            : rawValue;

        // Keep the fields this reader uses.
        if (fieldName === 'event') {
            this._eventName = value;
        }

        if (fieldName === 'data') {
            this._dataLines.push(value);
        }

        return undefined;
    }
}

/**
 * Builds the Hub harness requests and reads their answers for the Hub runner.
 *
 * @remarks
 * Compute-only, so every rule of the Hub runner that needs no network is unit tested: the run request (the G4
 * authentication travels only inside `recording.authentication`, and only for a recording run), the reading of
 * the harness and recorder lists, the explanation of a refused start, the mapping of Hub events to console lines,
 * and the files a finished run writes. The Hub decides what a run may do; nothing here checks what the Hub
 * checks.
 */
export class G4HubHarnessClient {
    /**
     * Reads the Hub's harness list into the choices of the run form.
     *
     * @remarks
     * Compute-only. Entries without a name are dropped; models and efforts keep their order and lose blank
     * entries, so the first one stays the default.
     *
     * @param body - The parsed body of `GET /api/v4/g4/harnesses`.
     * @returns The harnesses, in Hub order.
     */
    public static convertFromHarnessList(body: unknown): HubHarnessChoice[] {
        const entries: unknown[] = Array.isArray(body) ? body : [];

        return entries
            .map((entry) => {
                const fields = (entry ?? {}) as Record<string, unknown>;

                return {
                    efforts: G4HubHarnessClient.getTextList(fields.efforts),
                    models: G4HubHarnessClient.getTextList(fields.models),
                    name: G4HubHarnessClient.convertToText(fields.name).trim(),
                    type: G4HubHarnessClient.convertToText(fields.type).trim()
                };
            })
            .filter((harness) => harness.name.length > 0);
    }

    /**
     * Reads the Hub's recorder registry into the recorder choices of the run form.
     *
     * @remarks
     * Compute-only. Entries without a name are dropped, since a run names its recorder.
     *
     * @param body - The parsed body of `GET /api/v4/g4/recorders`.
     * @returns The registered recorders, in Hub order.
     */
    public static convertFromRecorderList(body: unknown): HubRecorderChoice[] {
        const entries: unknown[] = Array.isArray(body) ? body : [];

        return entries
            .map((entry) => {
                const fields = (entry ?? {}) as Record<string, unknown>;

                return {
                    baseUrl: G4HubHarnessClient.convertToText(fields.baseUrl).trim(),
                    kind: G4HubHarnessClient.convertToText(fields.kind).trim(),
                    name: G4HubHarnessClient.convertToText(fields.name).trim()
                };
            })
            .filter((recorder) => recorder.name.length > 0);
    }

    /**
     * Reads the result of a completed Hub run.
     *
     * @remarks
     * Compute-only. Every field is narrowed: an unknown status reads as failed, a flow entry without a recording id
     * is dropped, and a missing exit code is null (the Hub sends null for a stopped run).
     *
     * @param value - The `result` of a completed event.
     * @returns The result, or undefined when the value is not an object.
     */
    public static convertFromRunResult(value: unknown): HubRunResult | undefined {
        // Only an object can be a result.
        const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);

        if (!isObject) {
            return undefined;
        }

        // Keep the flows that name their recording, in stop order; an empty recording keeps a null flow.
        const fields = value as Record<string, unknown>;
        const flowEntries: unknown[] = Array.isArray(fields.flows) ? fields.flows : [];
        const flows = flowEntries
            .map((entry) => {
                const flowFields = (entry ?? {}) as Record<string, unknown>;

                return {
                    flow: flowFields.flow ?? null,
                    recordingId: G4HubHarnessClient.convertToText(flowFields.recordingId)
                };
            })
            .filter((flow) => flow.recordingId.length > 0);

        // A status the extension does not know is a failure, so it is never shown as a success.
        const statusText = G4HubHarnessClient.convertToText(fields.status);
        const status = HUB_OUTCOMES.has(statusText)
            ? statusText as AutonomousRunOutcome
            : 'failed';
        const isExitCodeNumber = typeof fields.exitCode === 'number' && Number.isFinite(fields.exitCode);
        const exitCode = isExitCodeNumber
            ? fields.exitCode as number
            : null;
        const isDurationNumber = typeof fields.durationMilliseconds === 'number' && Number.isFinite(fields.durationMilliseconds);
        const durationMilliseconds = isDurationNumber
            ? fields.durationMilliseconds as number
            : 0;

        return {
            durationMilliseconds,
            errors: G4HubHarnessClient.getTextList(fields.errors),
            exitCode,
            finalMessage: G4HubHarnessClient.convertToText(fields.finalMessage),
            flows,
            harness: G4HubHarnessClient.convertToText(fields.harness),
            runId: G4HubHarnessClient.convertToText(fields.runId),
            status
        };
    }

    /**
     * Names the console line kind of a Hub event.
     *
     * @remarks
     * Compute-only. The Hub sends the kinds of the local runner plus three of its own: `run` (the Hub started the
     * run) is shown as a start line, `flow` (a recording stopped and its flow is kept) as a result line, and
     * `completed` carries the result and is not a line. `session` names the agent's session and is not a line
     * either, as on the local runner.
     *
     * @param kind - The Hub event kind.
     * @returns The console kind, or an empty string when the event is not a console line.
     */
    public static convertToConsoleKind(kind: string): AutonomousAgentEventKind | '' {
        return Object.hasOwn(CONSOLE_KINDS, kind)
            ? CONSOLE_KINDS[kind]
            : '';
    }

    /**
     * Lists the files a finished Hub run writes into its run folder, and the scenarios they make.
     *
     * @remarks
     * Compute-only, so the folder layout is unit tested. It follows the local runner's layout: one
     * `scenarios/NN-<recordingId>/flow.json` per kept flow (an empty recording gets a scenario but no file), a
     * `scenarios.json` ledger in the helper's shape, `final-message.md` when the agent answered, and `run.json`
     * with the run state, the Hub's result summary, and the scenario totals. The flows are the only copy, since the
     * Hub keeps nothing after a run. The agent gives no verdict per recording through the Hub, so every scenario's
     * result stays `pending`.
     *
     * @param options - The finished run state and the Hub's result.
     * @returns The files, with paths relative to the run folder, and the scenarios.
     */
    public static convertToRunFiles(options: HubRunFilesOptions): HubRunFiles {
        const { result, state } = options;

        // One scenario per stopped recording, in stop order, each in its own numbered folder.
        const scenarios: AutonomousScenario[] = result.flows.map((flowEntry, position) => {
            const index = position + 1;
            const folder = `scenarios/${String(index).padStart(2, '0')}-${G4HubHarnessClient.getFolderName(flowEntry.recordingId)}`;
            const isFlowKept = flowEntry.flow !== null;
            const flowPath = isFlowKept
                ? `${folder}/flow.json`
                : '';
            const recording = isFlowKept
                ? 'saved'
                : 'empty';

            return {
                error: '',
                flowPath,
                folder,
                index,
                name: `Recording ${flowEntry.recordingId}`,
                note: '',
                recording,
                result: 'pending',
                ruleCount: G4HubHarnessClient.getRuleCount(flowEntry.flow),
                sessionId: flowEntry.recordingId,
                startedAt: '',
                stoppedAt: ''
            };
        });

        // Write each kept flow where its scenario points.
        const flowFiles: HubRunFile[] = scenarios
            .map((scenario, position) => ({ flow: result.flows[position].flow, scenario }))
            .filter((entry) => entry.flow !== null)
            .map((entry) => ({
                relativePath: entry.scenario.flowPath,
                text: G4HubHarnessClient.convertToJsonText(entry.flow)
            }));

        // Count the scenarios the way the local run summary does.
        const savedCount = scenarios.filter((scenario) => scenario.flowPath.length > 0).length;
        const runSummary = {
            ...state,
            exitCode: result.exitCode,
            hub: {
                durationMilliseconds: result.durationMilliseconds,
                errors: result.errors,
                harness: result.harness,
                runId: result.runId,
                status: result.status
            },
            scenarios: { failed: 0, passed: 0, saved: savedCount, total: scenarios.length }
        };

        // Keep the answer next to the flows only when the agent gave one.
        const answerFiles: HubRunFile[] = result.finalMessage.length > 0
            ? [{ relativePath: 'final-message.md', text: `${result.finalMessage}\n` }]
            : [];

        return {
            files: [
                ...flowFiles,
                { relativePath: 'scenarios.json', text: G4HubHarnessClient.convertToJsonText({ scenarios, version: 1 }) },
                ...answerFiles,
                { relativePath: 'run.json', text: G4HubHarnessClient.convertToJsonText(runSummary) }
            ],
            scenarios
        };
    }

    /**
     * Narrows a value to text.
     *
     * @remarks
     * Compute-only. Anything but text becomes an empty string, so an object never reaches a line or a path as
     * '[object Object]'. Shared with {@link G4HubEventStreamReader}.
     *
     * @param value - The value.
     * @returns The text, or an empty string.
     */
    public static convertToText(value: unknown): string {
        return typeof value === 'string'
            ? value
            : '';
    }

    /**
     * Builds the URL of the Hub's harness list.
     *
     * @param hubUrl - The Hub base URL; a trailing slash is ignored.
     * @returns The URL.
     */
    public static getHarnessesUrl(hubUrl: string): string {
        return `${G4HubHarnessClient.getBaseUrl(hubUrl)}${HARNESSES_ROUTE}`;
    }

    /**
     * Decides how a Hub run ended on this side.
     *
     * @remarks
     * Compute-only. The Hub's own status wins; a stream that ended without a result reads as stopped when the
     * user asked to stop, and as failed otherwise (the Hub or the connection went away).
     *
     * @param result - The Hub's result, or undefined when none arrived.
     * @param isStopRequested - Whether the user pressed Stop.
     * @returns The outcome.
     */
    public static getOutcome(result: HubRunResult | undefined, isStopRequested: boolean): AutonomousRunOutcome {
        if (result) {
            return result.status;
        }

        return isStopRequested
            ? 'stopped'
            : 'failed';
    }

    /**
     * Explains the outcome of a Hub run in one sentence, worded like the local runner's outcome.
     *
     * @remarks
     * Compute-only. A recording run counts its saved flows; a session that records nothing says nothing about
     * flows.
     *
     * @param options - The outcome, the failure reason, whether the run records, and the flow counts.
     * @returns The sentence.
     */
    public static getOutcomeMessage(options: HubOutcomeMessageOptions): string {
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
            : G4BrandingService.getText('the {hub} gave no reason');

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
     * Builds the URL of the Hub's recorder registry.
     *
     * @param hubUrl - The Hub base URL; a trailing slash is ignored.
     * @returns The URL.
     */
    public static getRecordersUrl(hubUrl: string): string {
        return `${G4HubHarnessClient.getBaseUrl(hubUrl)}${RECORDERS_ROUTE}`;
    }

    /**
     * Explains a run start the Hub refused, for the form's notice.
     *
     * @remarks
     * Compute-only. The Hub answers 400 (a bad request, an unknown recorder, or a recording without
     * authentication), 404 (an unknown harness), or 409 (a busy recorder) with a problem-details body; its field
     * errors say the most, then its `detail`, then its `title`. A body that is not JSON is shown as text, cut to a
     * readable length.
     *
     * @param statusCode - The HTTP status.
     * @param bodyText - The response body as text; empty when there is none.
     * @returns The explanation.
     */
    public static getStartFailureMessage(statusCode: number, bodyText: string): string {
        // Lead with what the status means, then add the Hub's own words.
        const leadText = START_FAILURE_LEADS[statusCode] ?? `The {hub} did not start the run (HTTP ${statusCode})`;
        const detailText = G4HubHarnessClient.getProblemText(bodyText);
        const messageText = detailText.length > 0
            ? `${leadText}: ${detailText}`
            : `${leadText}.`;

        return G4BrandingService.getText(messageText);
    }

    /**
     * Builds the URL that stops a Hub run.
     *
     * @param hubUrl - The Hub base URL; a trailing slash is ignored.
     * @param runId - The run id from the run's first event.
     * @returns The URL.
     */
    public static getStopUrl(hubUrl: string, runId: string): string {
        return `${G4HubHarnessClient.getHarnessesUrl(hubUrl)}/runs/${encodeURIComponent(runId)}`;
    }

    /**
     * Builds the request that starts a Hub run.
     *
     * @remarks
     * Compute-only. Only what the user chose is sent: an empty model or effort leaves the Hub's default, and a
     * time limit of 0 leaves the harness's own. A recording run names its recorder and sends the Recordings start
     * body with the G4 authentication; a session without a recorder sends no authentication at all. The Hub
     * validates the request, so nothing is checked here.
     *
     * @param options - The Hub, the harness, the prompt and choices, and the authentication.
     * @returns The URL and the JSON body.
     */
    public static newRunRequest(options: HubRunRequestOptions): HubRunRequest {
        const { authentication, effort, harnessName, hubUrl, model, prompt, recorder, timeoutMinutes } = options;

        // Start from the prompt and add each choice the user made.
        const body: Record<string, unknown> = { prompt };

        if (model.length > 0) {
            body.model = model;
        }

        if (effort.length > 0) {
            body.effort = effort;
        }

        // The authentication travels only inside the recording settings of a recording run.
        if (recorder.length > 0) {
            body.recorder = recorder;
            body.recording = { authentication };
        }

        if (timeoutMinutes > 0) {
            body.timeoutMinutes = timeoutMinutes;
        }

        return {
            body: JSON.stringify(body),
            url: `${G4HubHarnessClient.getHarnessesUrl(hubUrl)}/${encodeURIComponent(harnessName)}/runs`
        };
    }

    /**
     * Writes a value as indented JSON with a closing line break, as the local runner writes its files.
     *
     * @param value - The value.
     * @returns The JSON text.
     */
    private static convertToJsonText(value: unknown): string {
        return `${JSON.stringify(value, null, 2)}\n`;
    }

    /**
     * Normalizes the Hub base URL so every route is joined without a double slash.
     *
     * @param hubUrl - The Hub base URL.
     * @returns The URL without a trailing slash.
     */
    private static getBaseUrl(hubUrl: string): string {
        return hubUrl.endsWith('/')
            ? hubUrl.slice(0, -1)
            : hubUrl;
    }

    /**
     * Turns a recording id into a scenario folder name.
     *
     * @remarks
     * Compute-only. Characters a folder name cannot keep become dashes and the name is cut, so a recording id from
     * the network can never climb out of the run folder.
     *
     * @param recordingId - The recording id.
     * @returns The folder name part.
     */
    private static getFolderName(recordingId: string): string {
        const folderName = recordingId
            .replaceAll(UNSAFE_FOLDER_CHARACTER_PATTERN, '-')
            .slice(0, FOLDER_ID_LIMIT);
        const isNameless = folderName.replaceAll('.', '').replaceAll('-', '').length === 0;

        return isNameless
            ? UNNAMED_RECORDING_FOLDER
            : folderName;
    }

    /**
     * Reads the most telling message of a Hub error body.
     *
     * @remarks
     * Compute-only. Field errors (`errors`: name to messages) come first, then `detail`, then `title`; a body that
     * is not JSON is used as text.
     *
     * @param bodyText - The response body as text.
     * @returns One line of text, or an empty string.
     */
    private static getProblemText(bodyText: string): string {
        // A body that is not JSON is the message itself.
        let body: unknown;

        try {
            body = JSON.parse(bodyText);
        } catch {
            return bodyText.trim().slice(0, FAILURE_TEXT_LIMIT);
        }

        const isObject = body !== null && typeof body === 'object' && !Array.isArray(body);

        if (!isObject) {
            return '';
        }

        // Prefer the field errors, which name what was wrong with the request.
        const problem = body as Record<string, unknown>;
        const isErrorsObject = problem.errors !== null && typeof problem.errors === 'object';
        const errorGroups = isErrorsObject
            ? Object.values(problem.errors as Record<string, unknown>)
            : [];
        const errorTexts = errorGroups.flatMap((group) => G4HubHarnessClient.getTextList(group));

        if (errorTexts.length > 0) {
            return errorTexts.join(' ');
        }

        // Then the domain detail, then the generic title.
        const detailText = G4HubHarnessClient.convertToText(problem.detail).trim();

        return detailText.length > 0
            ? detailText
            : G4HubHarnessClient.convertToText(problem.title).trim();
    }

    /**
     * Counts the actions of a flow: the rules of every job of every stage.
     *
     * @remarks
     * Compute-only. A flow of another shape counts as no actions instead of failing the run's files.
     *
     * @param flow - The flow the Hub returned; null for an empty recording.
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
     * Narrows a list to its non-blank text entries, in order.
     *
     * @param value - The list.
     * @returns The text entries; empty when the value is not a list.
     */
    private static getTextList(value: unknown): string[] {
        const entries: unknown[] = Array.isArray(value) ? value : [];

        return entries
            .map((entry) => G4HubHarnessClient.convertToText(entry).trim())
            .filter((entry) => entry.length > 0);
    }
}

// Compile-time contracts are kept after the executable code: interfaces come before type aliases, and within
// each group a declaration is followed by the contracts it depends on, otherwise the order is A-Z.

/**
 * One harness the Hub can run, as the run form offers it.
 *
 * @remarks
 * Models the `HarnessSummaryModel` of the Hub; the Hub never lists executables, arguments, or environment values.
 */
export interface HubHarnessChoice {
    /** The reasoning efforts offered; the first is the default, empty means the tool's own. */
    efforts: string[];

    /** The models offered; the first is the default, empty means the tool's own. */
    models: string[];

    /** The harness name the run route takes. */
    name: string;

    /** The tool: claude, codex, hermes, or opencode. */
    type: string;
}

/**
 * The inputs of {@link G4HubHarnessClient.getOutcomeMessage}.
 */
export interface HubOutcomeMessageOptions {
    /** Whether the run recorded with a recorder; false for a session that records nothing. */
    isRecording: boolean;

    /** How the run ended. */
    outcome: AutonomousRunOutcome;

    /** Why a failed run failed; empty when no reason is known. */
    reason: string;

    /** The scenarios with a saved flow. */
    savedCount: number;

    /** All scenarios. */
    totalCount: number;
}

/**
 * One recorder registered on the Hub, as the run form offers it.
 *
 * @remarks
 * Models the recorder registry entry of the Hub: a run names the recorder, and the Hub routes to its address.
 */
export interface HubRecorderChoice {
    /** The recorder's address, shown as a hint. */
    baseUrl: string;

    /** The recorder family: uia, sap, chromium, or android. */
    kind: string;

    /** The registered name the run request takes. */
    name: string;
}

/**
 * One event of a Hub run's stream.
 *
 * @remarks
 * Models the `HarnessRunEventModel` of the Hub, plus the data as received, which the run folder keeps in
 * `events.jsonl`.
 */
export interface HubRunEvent {
    /** The message data as received (one JSON object), for the run's transcript. */
    dataText: string;

    /** What the event reports: run, session, ready, text, tool, error, flow, result, or completed. */
    kind: string;

    /** The run result; set only on the completed event, and absent when its result is not an object. */
    result?: HubRunResult;

    /** The Hub's run id, which the stop route takes. */
    runId: string;

    /** One line of text. */
    text: string;
}

/**
 * The files and scenarios of a finished Hub run.
 */
export interface HubRunFiles {
    /** The files to write, flows first and run.json last. */
    files: HubRunFile[];

    /** The scenarios, one per stopped recording, for the result view. */
    scenarios: AutonomousScenario[];
}

/**
 * One file a finished Hub run writes.
 */
export interface HubRunFile {
    /** The path relative to the run folder, with forward slashes. */
    relativePath: string;

    /** The file text. */
    text: string;
}

/**
 * The inputs of {@link G4HubHarnessClient.convertToRunFiles}.
 */
export interface HubRunFilesOptions {
    /** The Hub's result. */
    result: HubRunResult;

    /** The finished run state, written into run.json. */
    state: object;
}

/**
 * The result of a Hub run, carried by its completed event.
 *
 * @remarks
 * Models the `HarnessRunResultModel` of the Hub after narrowing. The flows are the only copy: the Hub keeps
 * nothing after the run.
 */
export interface HubRunResult {
    /** How long the run took, in milliseconds. */
    durationMilliseconds: number;

    /** The errors reported during the run. */
    errors: string[];

    /** The harness exit code; null when the run was stopped or never started. */
    exitCode: number | null;

    /** The agent's final answer; empty when it gave none. */
    finalMessage: string;

    /** Each recording the agent stopped, in stop order. */
    flows: HubRunFlow[];

    /** The harness name. */
    harness: string;

    /** The run id. */
    runId: string;

    /** How the run ended. */
    status: AutonomousRunOutcome;
}

/**
 * One recording a Hub run stopped, with the flow the Hub kept.
 */
export interface HubRunFlow {
    /** The flow; null for a recording that captured nothing. */
    flow: unknown;

    /** The recording id. */
    recordingId: string;
}

/**
 * The request that starts a Hub run.
 */
export interface HubRunRequest {
    /** The JSON body. */
    body: string;

    /** The absolute URL of the run route. */
    url: string;
}

/**
 * The inputs of {@link G4HubHarnessClient.newRunRequest}.
 */
export interface HubRunRequestOptions {
    /** The G4 authentication of the manifest; sent only for a recording run. */
    authentication: unknown;

    /** The reasoning effort; empty for the harness's default. */
    effort: string;

    /** The harness name, as the Hub lists it. */
    harnessName: string;

    /** The Hub base URL. */
    hubUrl: string;

    /** The model; empty for the harness's default. */
    model: string;

    /** What the agent is asked to do. */
    prompt: string;

    /** The registered recorder name; empty for a session that records nothing. */
    recorder: string;

    /** The run's time limit, in minutes; 0 keeps the harness's own. */
    timeoutMinutes: number;
}
