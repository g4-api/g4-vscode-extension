/*
 * Compute-only half of the Hub runner: the requests of the G4 Hub harnesses API and the reader of its run event
 * stream (Server-Sent Events), whose events are the shared run contract's.
 *
 * RESOURCES:
 * Hub harnesses routes: POST /api/v4/g4/harnesses/runs, DELETE /api/v4/g4/harnesses/runs/{id}; recorders:
 * GET /api/v4/g4/recorders (g4-services docs/rest-api)
 * Server-Sent Events: https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
 */
import { G4BrandingService } from './g4-branding-service';
import { G4HarnessRunContract } from './g4-harness-run-contract';

import type {
    HarnessRunEvent,
    HarnessRunEventKind,
    HarnessRunRequest
} from './g4-harness-run-contract';

// Route of the Hub harness runs, appended to the Hub base URL.
const RUNS_ROUTE = '/api/v4/g4/harnesses/runs';

// Route of the Hub recorder registry, appended to the Hub base URL.
const RECORDERS_ROUTE = '/api/v4/g4/recorders';

// Longest Hub text kept for a start failure, so a large HTML error page cannot flood the form.
const FAILURE_TEXT_LIMIT = 400;

// Field separator of a Server-Sent Events line, between the field name and its value.
const FIELD_SEPARATOR = ':';

// The event kinds of the run contract; a Hub event of another kind is skipped.
const EVENT_KINDS = new Set<string>(['completed', 'error', 'flow', 'ready', 'result', 'run', 'session', 'text', 'tool']);

// The first words of a refused start, by HTTP status; any other status gets a generic lead.
const START_FAILURE_LEADS: Record<number, string> = {
    400: 'The {hub} refused the run',
    404: 'The {hub} does not know a recorder of the run',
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
 * whose data is not a JSON object is skipped, since every Hub event is one. Each message becomes a run event of the
 * shared run contract.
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
    public addText(chunk: string): HarnessRunEvent[] {
        // Join the chunk to the unfinished line of the previous one.
        this._buffer += chunk;

        const events: HarnessRunEvent[] = [];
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
    public close(): HarnessRunEvent[] {
        // Read the unfinished line, then end the message the way a blank line ends it.
        const lastLine = this._buffer;

        this._buffer = '';

        const lineEvent = lastLine.length > 0
            ? this.readLine(lastLine)
            : undefined;
        const closingEvent = this.readLine('');

        return [lineEvent, closingEvent].filter((event): event is HarnessRunEvent => event !== undefined);
    }

    /**
     * Converts the data of one finished message into a run event.
     *
     * @remarks
     * Compute-only. The kind comes from the data and falls back to the message name; a kind the run contract does
     * not name is skipped, so a newer Hub cannot put an unknown line on the console. The result is read only from a
     * `completed` event. Text fields that are not text become empty.
     *
     * @param dataText - The joined data lines.
     * @param eventName - The message name.
     * @returns The event, or undefined when the data is not a JSON object or its kind is unknown.
     */
    private static convertToEvent(dataText: string, eventName: string): HarnessRunEvent | undefined {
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

        // Narrow every field, so the console never receives an object as text, and keep only contract kinds.
        const fields = data as Record<string, unknown>;
        const kind = G4HubHarnessClient.convertToText(fields.kind) || eventName;

        if (!EVENT_KINDS.has(kind)) {
            return undefined;
        }

        const event: HarnessRunEvent = {
            kind: kind as HarnessRunEventKind,
            runId: G4HubHarnessClient.convertToText(fields.runId),
            text: G4HubHarnessClient.convertToText(fields.text)
        };
        const result = kind === 'completed'
            ? G4HarnessRunContract.convertFromResult(fields.result)
            : undefined;

        return result
            ? { ...event, result }
            : event;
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
    private readLine(line: string): HarnessRunEvent | undefined {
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
 * Compute-only, so every rule of the Hub runner that needs no network is unit tested: the run request (the shared
 * run contract's request, sent as it is), the routes, the reading of the recorder list, and the explanation of a
 * refused start. The Hub decides what a run may do; nothing here checks what the Hub checks.
 */
export class G4HubHarnessClient {
    /**
     * Reads the Hub's recorder registry into the recorder choices of the run form.
     *
     * @remarks
     * Compute-only. Entries without a name are dropped, since a run names its recorders.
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
     * Compute-only. The Hub answers 400 (an unknown harness type, an executable it cannot find, an empty prompt, a
     * recorder named twice, or a recording without authentication), 404 (a recorder that is not registered), or 409
     * (a busy recorder) with an error body; its field errors say the most, then its `detail`, then its `title`. A
     * body that is not JSON is shown as text, cut to a readable length.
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
        return `${G4HubHarnessClient.getBaseUrl(hubUrl)}${RUNS_ROUTE}/${encodeURIComponent(runId)}`;
    }

    /**
     * Builds the request that starts a Hub run.
     *
     * @remarks
     * Compute-only. The body is the shared run contract's request as it is: the harness (type, executable, arguments,
     * environment, model, effort), the prompt, the recorder names, the recording settings with the G4 authentication
     * (present only for a recording run), and the time limit. The route names no harness: the Hub keeps no harness
     * settings. The Hub validates the request, so nothing is checked here.
     *
     * @param hubUrl - The Hub base URL; a trailing slash is ignored.
     * @param request - The run request.
     * @returns The URL and the JSON body.
     */
    public static newRunRequest(hubUrl: string, request: HarnessRunRequest): HubRunRequest {
        return {
            body: JSON.stringify(request),
            url: `${G4HubHarnessClient.getBaseUrl(hubUrl)}${RUNS_ROUTE}`
        };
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
 * One recorder registered on the Hub, as the run form offers it.
 *
 * @remarks
 * Models the recorder registry entry of the Hub: a run names the recorder, and the Hub routes to its address.
 */
export interface HubRecorderChoice {
    /** The recorder's address, shown as a hint. */
    baseUrl: string;

    /** The recorder family: uia, sap, swing, chromium, or android. */
    kind: string;

    /** The registered name the run request takes. */
    name: string;
}

/**
 * The request that starts a Hub run.
 */
export interface HubRunRequest {
    /** The JSON body: the run contract's request. */
    body: string;

    /** The absolute URL of the run route. */
    url: string;
}
