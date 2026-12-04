/*
 * Unit tests for the compute-only half of the Hub runner: the run event stream reader (Server-Sent Events, split
 * at every chunk boundary), the run request (the shared contract's request on the route without a harness name),
 * the reading of the Hub's recorder list, and the explanation of a refused start. The stream is a trimmed copy of
 * what the Hub's harnesses route sends for a recording run.
 */
import * as assert from 'node:assert/strict';

import {
    G4HubEventStreamReader,
    G4HubHarnessClient
} from '../../services/g4-hub-harness-client';

import type {
    HarnessRunEvent,
    HarnessRunRequest
} from '../../services/g4-harness-run-contract';

// The flow one recording returned: one stage, one job, two rules.
const FLOW = { stages: [{ jobs: [{ rules: [{ pluginName: 'InvokeClick' }, { pluginName: 'SendKeys' }] }] }] };

// The result a completed event carries: one kept flow, one empty recording, and the agent's answer.
const RESULT = {
    durationMilliseconds: 8389,
    errors: [],
    exitCode: 0,
    finalMessage: 'Recorded the login.',
    flows: [{ flow: FLOW, recordingId: 'rec-1' }, { flow: null, recordingId: 'rec/../2' }],
    harness: 'claude',
    runId: 'run-1',
    status: 'completed'
};

// A Hub run stream: a keep-alive comment, the run, the agent's steps, a kept flow, and the completed event.
const STREAM_TEXT = [
    ': keep-alive',
    '',
    'event: run',
    `data: ${JSON.stringify({ kind: 'run', runId: 'run-1', text: 'Run run-1 started with harness \'claude\'.' })}`,
    '',
    'event: session',
    `data: ${JSON.stringify({ kind: 'session', runId: 'run-1', text: 'session-7' })}`,
    '',
    'event: tool',
    `data: ${JSON.stringify({ kind: 'tool', runId: 'run-1', text: 'g4_StartRecording' })}`,
    '',
    'event: flow',
    `data: ${JSON.stringify({ kind: 'flow', runId: 'run-1', text: 'Recording rec-1 stopped; its flow is kept for the result.' })}`,
    '',
    'event: completed',
    `data: ${JSON.stringify({ kind: 'completed', result: RESULT, runId: 'run-1', text: 'Run run-1 ended: completed.' })}`,
    '',
    ''
].join('\r\n');

/**
 * Reads a whole stream in the given chunks, then closes it.
 *
 * @param chunks - The stream text, split as the network delivered it.
 * @returns Every event the stream holds.
 */
const readStream = (chunks: string[]): HarnessRunEvent[] => {
    const reader = new G4HubEventStreamReader();
    const events = chunks.flatMap((chunk) => reader.addText(chunk));

    return [...events, ...reader.close()];
};

describe('G4HubEventStreamReader', () => {
    it('reads the run, session, tool, flow, and completed events, skipping comments', () => {
        const events = readStream([STREAM_TEXT]);

        assert.deepEqual(events.map((event) => [event.kind, event.runId, event.text]), [
            ['run', 'run-1', 'Run run-1 started with harness \'claude\'.'],
            ['session', 'run-1', 'session-7'],
            ['tool', 'run-1', 'g4_StartRecording'],
            ['flow', 'run-1', 'Recording rec-1 stopped; its flow is kept for the result.'],
            ['completed', 'run-1', 'Run run-1 ended: completed.']
        ]);
        assert.equal(events[4].result?.status, 'completed');
        assert.equal(events[4].result?.flows.length, 2);
        assert.equal(events[0].result, undefined);
    });

    it('reads the same events whatever the chunk boundaries, CR LF pairs split included', () => {
        const expected = readStream([STREAM_TEXT]);

        // Split the stream at every position, then into single characters.
        for (let splitIndex = 1; splitIndex < STREAM_TEXT.length; splitIndex++) {
            const events = readStream([STREAM_TEXT.slice(0, splitIndex), STREAM_TEXT.slice(splitIndex)]);

            assert.deepEqual(events, expected, `split at ${splitIndex}`);
        }

        assert.deepEqual(readStream([...STREAM_TEXT]), expected);
    });

    it('reads LF and CR line ends, joins data lines, takes the kind from the event name, and skips non-JSON data and unknown kinds', () => {
        const events = readStream([
            'event: text\ndata: {"runId": "run-1",\ndata: "text": "two lines"}\n\n',
            'event: text\rdata: not json\r\r',
            'data: {"kind": "error", "runId": "run-1", "text": 42}\n\n',
            'event: progress\ndata: {"runId": "run-1", "text": "a kind the contract does not name"}\n\n'
        ]);

        assert.deepEqual(events.map((event) => [event.kind, event.text]), [
            ['text', 'two lines'],
            ['error', '']
        ]);
    });

    it('returns the last message of a stream cut before its blank line', () => {
        const reader = new G4HubEventStreamReader();
        const firstEvents = reader.addText('event: result\ndata: {"kind": "result", "runId": "run-1", "text": "DONE"}');

        assert.deepEqual(firstEvents, []);
        assert.deepEqual(reader.close().map((event) => [event.kind, event.text]), [['result', 'DONE']]);
    });
});

describe('G4HubHarnessClient run request', () => {
    // A recording request as the run form builds it, with a provider key in the harness environment.
    const request: HarnessRunRequest = {
        harness: {
            arguments: ['--permission-mode', 'bypassPermissions'],
            effort: 'high',
            environment: { PROVIDER_API_KEY: 'provider-key' },
            executable: '',
            model: 'claude-opus-5-5',
            type: 'claude'
        },
        prompt: 'Record a login with a wrong password.',
        recorders: ['desk'],
        recording: { authentication: { password: 'secret', token: 'g4-token', username: 'user' } },
        timeoutMinutes: 30
    };

    it('posts the contract request as it is, on the run route that names no harness', () => {
        const runRequest = G4HubHarnessClient.newRunRequest('http://hub:9944/', request);

        assert.equal(runRequest.url, 'http://hub:9944/api/v4/g4/harnesses/runs');
        assert.deepEqual(JSON.parse(runRequest.body), request);

        // The token appears once, inside the recording settings.
        assert.equal(runRequest.body.split('g4-token').length, 2);
    });

    it('sends no recording settings, and so no token, for a session that records nothing', () => {
        const sessionRequest: HarnessRunRequest = { ...request, recorders: [], recording: undefined, timeoutMinutes: 0 };
        const runRequest = G4HubHarnessClient.newRunRequest('http://hub:9944', sessionRequest);
        const body = JSON.parse(runRequest.body);

        assert.deepEqual(body.recorders, []);
        assert.equal('recording' in body, false);
        assert.ok(!runRequest.body.includes('g4-token'));
    });

    it('builds the recorder and stop routes without a double slash', () => {
        assert.equal(G4HubHarnessClient.getRecordersUrl('http://hub:9944'), 'http://hub:9944/api/v4/g4/recorders');
        assert.equal(G4HubHarnessClient.getStopUrl('http://hub:9944/', 'run 1'), 'http://hub:9944/api/v4/g4/harnesses/runs/run%201');
    });
});

describe('G4HubHarnessClient answers', () => {
    it('reads the recorder list, dropping entries without a name', () => {
        const recorders = G4HubHarnessClient.convertFromRecorderList([
            { baseUrl: 'http://machine-b:9955', kind: 'uia', name: 'desk' },
            { baseUrl: 'http://machine-c:9955', kind: 'uia' },
            'not a recorder'
        ]);

        assert.deepEqual(recorders, [{ baseUrl: 'http://machine-b:9955', kind: 'uia', name: 'desk' }]);
        assert.deepEqual(G4HubHarnessClient.convertFromRecorderList({ recorders: [] }), []);
    });

    it('explains a refused start by its status and the Hub\'s problem details', () => {
        const badRequest = JSON.stringify({ errors: { request: ['A harness run needs a prompt.'] }, status: 400, title: 'Bad Request' });
        const notFound = JSON.stringify({ errors: { request: ['Recorder \'desk\' is not registered.'] }, status: 404 });
        const conflict = JSON.stringify({ detail: 'Recorder \'desk\' already serves run run-1.', status: 409, title: 'Conflict' });

        assert.equal(G4HubHarnessClient.getStartFailureMessage(400, badRequest), 'The G4 Hub refused the run: A harness run needs a prompt.');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(404, notFound), 'The G4 Hub does not know a recorder of the run: Recorder \'desk\' is not registered.');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(409, conflict), 'The recorder already serves another run: Recorder \'desk\' already serves run run-1.');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(500, ''), 'The G4 Hub did not start the run (HTTP 500).');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(502, 'Bad gateway'), 'The G4 Hub did not start the run (HTTP 502): Bad gateway');
    });
});
