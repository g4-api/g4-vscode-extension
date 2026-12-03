/*
 * Unit tests for the compute-only half of the Hub runner: the run event stream reader (Server-Sent Events, split
 * at every chunk boundary), the run request (the G4 token only inside recording.authentication), the reading of
 * the Hub's lists, the explanation of a refused start, and the files a finished Hub run writes. The stream is a
 * trimmed copy of what the Hub's harnesses route sends for a recording run.
 */
import * as assert from 'node:assert/strict';

import {
    G4HubEventStreamReader,
    G4HubHarnessClient
} from '../../services/g4-hub-harness-client';

import type {
    HubRunEvent,
    HubRunResult
} from '../../services/g4-hub-harness-client';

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
const readStream = (chunks: string[]): HubRunEvent[] => {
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
        const expected = readStream([STREAM_TEXT]).map((event) => event.dataText);

        // Split the stream at every position, then into single characters.
        for (let splitIndex = 1; splitIndex < STREAM_TEXT.length; splitIndex++) {
            const events = readStream([STREAM_TEXT.slice(0, splitIndex), STREAM_TEXT.slice(splitIndex)]);

            assert.deepEqual(events.map((event) => event.dataText), expected, `split at ${splitIndex}`);
        }

        assert.deepEqual(readStream([...STREAM_TEXT]).map((event) => event.dataText), expected);
    });

    it('reads LF and CR line ends, joins data lines, takes the kind from the event name, and skips non-JSON data', () => {
        const events = readStream([
            'event: text\ndata: {"runId": "run-1",\ndata: "text": "two lines"}\n\n',
            'event: text\rdata: not json\r\r',
            'data: {"kind": "error", "runId": "run-1", "text": 42}\n\n'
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
    it('sends the token only inside recording.authentication of a recording run, with the choices the user made', () => {
        const request = G4HubHarnessClient.newRunRequest({
            authentication: { password: 'secret', token: 'g4-token', username: 'user' },
            effort: 'high',
            harnessName: 'claude sandbox',
            hubUrl: 'http://hub:9944/',
            model: 'claude-opus-5-5',
            prompt: 'Record a login with a wrong password.',
            recorder: 'desk',
            timeoutMinutes: 30
        });
        const body = JSON.parse(request.body);

        assert.equal(request.url, 'http://hub:9944/api/v4/g4/harnesses/claude%20sandbox/runs');
        assert.deepEqual(body, {
            effort: 'high',
            model: 'claude-opus-5-5',
            prompt: 'Record a login with a wrong password.',
            recorder: 'desk',
            recording: { authentication: { password: 'secret', token: 'g4-token', username: 'user' } },
            timeoutMinutes: 30
        });

        // The token appears once, inside the recording settings.
        assert.equal(request.body.split('g4-token').length, 2);
    });

    it('sends no authentication, recorder, or empty choices for a session that records nothing', () => {
        const request = G4HubHarnessClient.newRunRequest({
            authentication: { token: 'g4-token' },
            effort: '',
            harnessName: 'hermes',
            hubUrl: 'http://hub:9944',
            model: '',
            prompt: 'Check the order screen.',
            recorder: '',
            timeoutMinutes: 0
        });

        assert.deepEqual(JSON.parse(request.body), { prompt: 'Check the order screen.' });
        assert.ok(!request.body.includes('g4-token'));
    });

    it('builds the list and stop routes without a double slash', () => {
        assert.equal(G4HubHarnessClient.getHarnessesUrl('http://hub:9944/'), 'http://hub:9944/api/v4/g4/harnesses');
        assert.equal(G4HubHarnessClient.getRecordersUrl('http://hub:9944'), 'http://hub:9944/api/v4/g4/recorders');
        assert.equal(G4HubHarnessClient.getStopUrl('http://hub:9944', 'run 1'), 'http://hub:9944/api/v4/g4/harnesses/runs/run%201');
    });
});

describe('G4HubHarnessClient answers', () => {
    it('reads the harness and recorder lists, dropping entries without a name', () => {
        const harnesses = G4HubHarnessClient.convertFromHarnessList([
            { efforts: ['high', '', 3], models: ['claude-opus-5-5'], name: 'claude', type: 'claude' },
            { name: '', type: 'codex' },
            'not a harness'
        ]);
        const recorders = G4HubHarnessClient.convertFromRecorderList([
            { baseUrl: 'http://machine-b:9955', kind: 'uia', name: 'desk' },
            { baseUrl: 'http://machine-c:9955', kind: 'uia' }
        ]);

        assert.deepEqual(harnesses, [{ efforts: ['high'], models: ['claude-opus-5-5'], name: 'claude', type: 'claude' }]);
        assert.deepEqual(recorders, [{ baseUrl: 'http://machine-b:9955', kind: 'uia', name: 'desk' }]);
        assert.deepEqual(G4HubHarnessClient.convertFromHarnessList({ harnesses: [] }), []);
    });

    it('explains a refused start by its status and the Hub\'s problem details', () => {
        const badRequest = JSON.stringify({ errors: { recorder: ['Recorder \'desk\' is not registered.'] }, status: 400, title: 'Bad Request' });
        const notFound = JSON.stringify({ errors: { name: ['Harness \'gemini\' is not configured.'] }, status: 404 });
        const conflict = JSON.stringify({ detail: 'Recorder \'desk\' already serves run run-1.', status: 409, title: 'Conflict' });

        assert.equal(G4HubHarnessClient.getStartFailureMessage(400, badRequest), 'The G4 Hub refused the run: Recorder \'desk\' is not registered.');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(404, notFound), 'The G4 Hub does not offer this harness: Harness \'gemini\' is not configured.');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(409, conflict), 'The recorder already serves another run: Recorder \'desk\' already serves run run-1.');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(500, ''), 'The G4 Hub did not start the run (HTTP 500).');
        assert.equal(G4HubHarnessClient.getStartFailureMessage(502, 'Bad gateway'), 'The G4 Hub did not start the run (HTTP 502): Bad gateway');
    });

    it('maps the Hub event kinds to console lines, leaving session and completed out', () => {
        const kinds = ['run', 'session', 'ready', 'text', 'tool', 'error', 'flow', 'result', 'completed', 'toString'];

        assert.deepEqual(kinds.map((kind) => G4HubHarnessClient.convertToConsoleKind(kind)), [
            'ready', '', 'ready', 'text', 'tool', 'error', 'result', 'result', '', ''
        ]);
    });

    it('reads an unknown status as failed and keeps a stopped run\'s null exit code', () => {
        const unknown = G4HubHarnessClient.convertFromRunResult({ ...RESULT, status: 'exploded' });
        const stopped = G4HubHarnessClient.convertFromRunResult({ ...RESULT, exitCode: null, status: 'stopped' });

        assert.equal(unknown?.status, 'failed');
        assert.equal(stopped?.exitCode, null);
        assert.equal(G4HubHarnessClient.convertFromRunResult('not a result'), undefined);
        assert.equal(G4HubHarnessClient.getOutcome(undefined, true), 'stopped');
        assert.equal(G4HubHarnessClient.getOutcome(undefined, false), 'failed');
    });
});

describe('G4HubHarnessClient run files', () => {
    it('writes one numbered scenario folder per kept flow, the ledger, the answer, and run.json last', () => {
        const result = G4HubHarnessClient.convertFromRunResult(RESULT) as HubRunResult;
        const runFiles = G4HubHarnessClient.convertToRunFiles({ result, state: { harnessName: 'claude', isHub: true } });

        // The empty recording gets a scenario but no flow file, and its id cannot climb out of the run folder.
        assert.deepEqual(runFiles.files.map((file) => file.relativePath), [
            'scenarios/01-rec-1/flow.json',
            'scenarios.json',
            'final-message.md',
            'run.json'
        ]);
        assert.deepEqual(runFiles.scenarios.map((scenario) => [scenario.folder, scenario.recording, scenario.flowPath, scenario.ruleCount]), [
            ['scenarios/01-rec-1', 'saved', 'scenarios/01-rec-1/flow.json', 2],
            ['scenarios/02-rec-..-2', 'empty', '', 0]
        ]);

        // The flow is saved as the Hub returned it, and run.json counts the scenarios.
        const flowFile = JSON.parse(runFiles.files[0].text);
        const runSummary = JSON.parse(runFiles.files[3].text);

        assert.deepEqual(flowFile, FLOW);
        assert.equal(runFiles.files[2].text, 'Recorded the login.\n');
        assert.deepEqual(runSummary.scenarios, { failed: 0, passed: 0, saved: 1, total: 2 });
        assert.equal(runSummary.hub.status, 'completed');
        assert.equal(runSummary.harnessName, 'claude');
    });

    it('writes no answer file when the agent gave none, and words the outcome like the local runner', () => {
        const result = G4HubHarnessClient.convertFromRunResult({ ...RESULT, finalMessage: '', flows: [] }) as HubRunResult;
        const runFiles = G4HubHarnessClient.convertToRunFiles({ result, state: {} });

        assert.deepEqual(runFiles.files.map((file) => file.relativePath), ['scenarios.json', 'run.json']);
        assert.equal(
            G4HubHarnessClient.getOutcomeMessage({ isRecording: true, outcome: 'completed', reason: '', savedCount: 1, totalCount: 2 }),
            'The agent finished: 1 of 2 scenario flows saved.');
        assert.equal(
            G4HubHarnessClient.getOutcomeMessage({ isRecording: false, outcome: 'failed', reason: 'the harness exited with code 1', savedCount: 0, totalCount: 0 }),
            'The session failed (the harness exited with code 1).');
    });
});
