/*
 * Unit tests for the Hub runner against a Hub stand-in on a free local port: the harness and recorder lists, a
 * streamed run whose result is saved into the run folder, and a stop that still receives the run's flows.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { G4HubHarnessRunService } from '../../services/g4-hub-harness-run-service';

import type { AddressInfo } from 'node:net';

import type { HubRunState } from '../../services/g4-hub-harness-run-service';

// The flow the stand-in's recording returned.
const FLOW = { stages: [{ jobs: [{ rules: [{ pluginName: 'InvokeClick' }] }] }] };

/**
 * Writes one Server-Sent Events message, named by the event's kind.
 *
 * @param response - The open stream.
 * @param event - The event.
 */
const writeEvent = (response: http.ServerResponse, event: Record<string, unknown>): void => {
    response.write(`event: ${event.kind as string}\ndata: ${JSON.stringify(event)}\n\n`);
};

/**
 * Starts a Hub stand-in on a free local port.
 *
 * @param onRequest - Answers each request.
 * @returns The server and its base URL.
 */
const startHub = async (onRequest: http.RequestListener): Promise<{ hub: http.Server, hubUrl: string }> => {
    const hub = http.createServer(onRequest);

    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));

    return { hub, hubUrl: `http://127.0.0.1:${(hub.address() as AddressInfo).port}` };
};

/**
 * Creates a Hub run service whose run already started, with its transcript open in a new run folder.
 *
 * @param hubUrl - The Hub the run was sent to.
 * @returns The service, its internals, and the run folder.
 */
const newRunningService = (hubUrl: string): RunningService => {
    // Stand in for the logger, so no host is needed.
    const logger = { error: () => undefined, information: () => undefined, warning: () => undefined };
    const service = new G4HubHarnessRunService({ logger } as any);
    const internals = service as unknown as RunServiceInternals;
    const runFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-hub-run-'));

    // Inject the state startRun leaves once the Hub accepted a recording run.
    internals._abortController = new AbortController();
    internals._eventsStream = fs.createWriteStream(path.join(runFolder, 'events.jsonl'), { encoding: 'utf8' });
    internals._state = { ...internals._state, hubUrl, isRecording: true, phase: 'running', recorderNames: ['desk'], runFolder };

    return { internals, runFolder, service };
};

describe('G4HubHarnessRunService choices', () => {
    it('reads the harnesses and recorders the Hub lists', async () => {
        const { hub, hubUrl } = await startHub((request, response) => {
            const isHarnesses = request.url === '/api/v4/g4/harnesses';
            const answer = isHarnesses
                ? [{ efforts: [], models: ['nvidia/nemotron'], name: 'hermes', type: 'hermes' }]
                : [{ baseUrl: 'http://machine-b:9955', kind: 'uia', name: 'desk' }];

            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify(answer));
        });

        try {
            const choices = await G4HubHarnessRunService.getChoices(hubUrl);

            assert.equal(choices.issue, '');
            assert.deepEqual(choices.harnesses.map((harness) => [harness.name, harness.type]), [['hermes', 'hermes']]);
            assert.deepEqual(choices.recorders.map((recorder) => recorder.name), ['desk']);
        } finally {
            hub.close();
        }
    });

    it('explains empty lists when the Hub answers with an error', async () => {
        const { hub, hubUrl } = await startHub((_request, response) => {
            response.writeHead(404);
            response.end();
        });

        try {
            const choices = await G4HubHarnessRunService.getChoices(hubUrl);

            assert.deepEqual([choices.harnesses, choices.recorders], [[], []]);
            assert.ok(choices.issue.includes('HTTP 404'), choices.issue);
        } finally {
            hub.close();
        }
    });
});

describe('G4HubHarnessRunService run stream', () => {
    it('streams the events into the console and saves the result into the run folder', async () => {
        // A Hub stand-in that streams a whole recording run in one response.
        const { hub, hubUrl } = await startHub((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            writeEvent(response, { kind: 'run', runId: 'run-1', text: 'Run run-1 started with harness \'claude\'.' });
            writeEvent(response, { kind: 'tool', runId: 'run-1', text: 'g4_StartRecording' });
            writeEvent(response, { kind: 'flow', runId: 'run-1', text: 'Recording rec-1 stopped; its flow is kept for the result.' });
            writeEvent(response, {
                kind: 'completed',
                result: { exitCode: 0, finalMessage: 'Recorded the login.', flows: [{ flow: FLOW, recordingId: 'rec-1' }], runId: 'run-1', status: 'completed' },
                runId: 'run-1',
                text: 'Run run-1 ended: completed.'
            });
            response.end();
        });
        const { internals, runFolder, service } = newRunningService(hubUrl);

        try {
            const response = await fetch(`${hubUrl}/api/v4/g4/harnesses/claude/runs`, { method: 'POST' });

            await internals.readEvents(response.body as ReadableStream<Uint8Array>);

            // The console shows the run, the tool call, and the kept flow; the result closes the run.
            const { events, scenarios, state } = service.snapshot;

            assert.deepEqual(events.map((event) => event.kind), ['ready', 'tool', 'result']);
            assert.equal(state.phase, 'finished');
            assert.equal(state.outcome, 'completed');
            assert.equal(state.message, 'The agent finished: 1 of 1 scenario flows saved.');
            assert.deepEqual(scenarios.map((scenario) => scenario.flowPath), ['scenarios/01-rec-1/flow.json']);

            // The run folder holds the flow, the answer, the summary, and the transcript.
            const flow = JSON.parse(fs.readFileSync(path.join(runFolder, 'scenarios', '01-rec-1', 'flow.json'), 'utf8'));
            const runSummary = JSON.parse(fs.readFileSync(path.join(runFolder, 'run.json'), 'utf8'));
            const transcriptLines = fs.readFileSync(path.join(runFolder, 'events.jsonl'), 'utf8').trim().split('\n');

            assert.deepEqual(flow, FLOW);
            assert.equal(fs.readFileSync(path.join(runFolder, 'final-message.md'), 'utf8'), 'Recorded the login.\n');
            assert.equal(runSummary.outcome, 'completed');
            assert.equal(transcriptLines.length, 4);
        } finally {
            hub.close();
            fs.rmSync(runFolder, { force: true, recursive: true });
        }
    });

    it('stops the run through the stop route and still saves the flows of the stopped run', async () => {
        // A Hub stand-in whose stream stays open until the stop route ends the run with a stopped result.
        const requests: string[] = [];
        let runStream: http.ServerResponse | undefined;
        const { hub, hubUrl } = await startHub((request, response) => {
            requests.push(`${request.method} ${request.url}`);

            if (request.method === 'DELETE') {
                response.writeHead(204);
                response.end();
                writeEvent(runStream as http.ServerResponse, {
                    kind: 'completed',
                    result: { exitCode: null, flows: [{ flow: FLOW, recordingId: 'rec-1' }], runId: 'run-1', status: 'stopped' },
                    runId: 'run-1',
                    text: 'Run run-1 ended: stopped.'
                });
                runStream?.end();
                return;
            }

            runStream = response;
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            writeEvent(response, { kind: 'run', runId: 'run-1', text: 'Run run-1 started.' });
        });
        const { internals, runFolder, service } = newRunningService(hubUrl);

        try {
            // Follow the stream, and stop the run once its id arrived.
            const response = await fetch(`${hubUrl}/api/v4/g4/harnesses/claude/runs`, { method: 'POST' });
            const reading = internals.readEvents(response.body as ReadableStream<Uint8Array>);

            while (internals._runId === '') {
                await new Promise((resolve) => setImmediate(resolve));
            }

            await service.stopRun();
            await reading;

            assert.deepEqual(requests, ['POST /api/v4/g4/harnesses/claude/runs', 'DELETE /api/v4/g4/harnesses/runs/run-1']);
            assert.equal(service.snapshot.state.outcome, 'stopped');
            assert.equal(service.snapshot.state.message, 'The run was stopped: 1 of 1 scenario flows saved.');
            assert.ok(fs.existsSync(path.join(runFolder, 'scenarios', '01-rec-1', 'flow.json')));
        } finally {
            hub.close();
            fs.rmSync(runFolder, { force: true, recursive: true });
        }
    });
});

// The contracts below are compile-time only, so they follow the tests.

/**
 * A Hub run service with a started run, as the tests drive it.
 */
interface RunningService {
    /** The service's private members the tests set and call. */
    internals: RunServiceInternals;

    /** The run folder the run writes into. */
    runFolder: string;

    /** The service. */
    service: G4HubHarnessRunService;
}

/**
 * The private members of the Hub run service the tests reach; a copy of the service's own, limited to what is used.
 */
interface RunServiceInternals {
    /** Aborts the run's stream. */
    _abortController: AbortController | undefined;

    /** The run's transcript. */
    _eventsStream: fs.WriteStream | undefined;

    /** The Hub's run id. */
    _runId: string;

    /** The run state. */
    _state: HubRunState;

    /** Reads the run's stream until it ends, then closes the run. */
    readEvents: (body: ReadableStream<Uint8Array>) => Promise<void>;
}
