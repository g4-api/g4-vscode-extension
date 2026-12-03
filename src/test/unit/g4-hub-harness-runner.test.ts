/*
 * Unit tests for the Hub runner against a Hub stand-in on a free local port, driven through the run service as the
 * run page drives it: the recorder list, the contract request on the run route, a streamed run whose result is saved
 * in the shared run folder layout, a refused start that writes nothing, a stop that still receives the run's flows,
 * and a stream that ends without a result.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { G4AutonomousRunService } from '../../services/g4-autonomous-run-service';
import { G4HubHarnessRunner } from '../../services/g4-hub-harness-runner';

import type { AddressInfo } from 'node:net';

import type { HarnessRunRequest } from '../../services/g4-harness-run-contract';

// The flow the stand-in's recording returned.
const FLOW = { stages: [{ jobs: [{ rules: [{ pluginName: 'InvokeClick' }] }] }] };

// The request the run form builds for a Hub run that records with the Hub's "desk" recorder.
const REQUEST: HarnessRunRequest = {
    harness: { arguments: [], effort: 'high', environment: {}, executable: '', model: 'claude-opus-5-5', type: 'claude' },
    prompt: 'Record a login.',
    recorders: ['desk'],
    recording: { authentication: { token: 'g4-token' } },
    timeoutMinutes: 0
};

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
 * Starts a Hub stand-in on a free local port that records every request with its body.
 *
 * @param onRequest - Answers each request, with the body already read.
 * @returns The server, its base URL, and the requests it received.
 */
const startHub = async (onRequest: (request: http.IncomingMessage, response: http.ServerResponse, body: string) => void): Promise<HubStandIn> => {
    const requests: ReceivedRequest[] = [];
    const hub = http.createServer((request, response) => {
        let body = '';

        request.on('data', (chunk) => {
            body += chunk;
        });
        request.on('end', () => {
            requests.push({ body, line: `${request.method} ${request.url}` });
            onRequest(request, response, body);
        });
    });

    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));

    return { hub, hubUrl: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, requests };
};

/**
 * Creates a run service whose Hub runner sends to the given Hub, and an empty runs folder.
 *
 * @param hubUrl - The Hub the runner sends to.
 * @returns The service, its Hub runner, and the runs folder.
 */
const newServices = (hubUrl: string): RunServices => {
    // Stand in for the logger and the local runner, so no host and no process are needed.
    const logger = { error: () => undefined, information: () => undefined, warning: () => undefined } as any;
    const localRunner = { start: async () => 'not used', stop: async () => undefined };
    const service = new G4AutonomousRunService({
        hubRunner: new G4HubHarnessRunner({ getHubUrl: () => hubUrl, logger }),
        localRunner,
        logger
    });
    const runsFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-hub-runs-'));

    return { runsFolder, service };
};

/**
 * Waits until the run is finished and its files are written.
 *
 * @param service - The run service.
 */
const waitForFinish = async (service: G4AutonomousRunService): Promise<void> => {
    while (service.snapshot.state.phase !== 'finished') {
        await new Promise((resolve) => setImmediate(resolve));
    }

    await (service as unknown as { _whenFinished: Promise<void> })._whenFinished;
};

describe('G4HubHarnessRunner recorders', () => {
    it('reads the recorders the Hub registered', async () => {
        const { hub, hubUrl, requests } = await startHub((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify([{ baseUrl: 'http://machine-b:9955', kind: 'uia', name: 'desk' }]));
        });

        try {
            const choices = await G4HubHarnessRunner.getRecorders(hubUrl);

            assert.equal(choices.issue, '');
            assert.deepEqual(choices.recorders.map((recorder) => recorder.name), ['desk']);
            assert.deepEqual(requests.map((request) => request.line), ['GET /api/v4/g4/recorders']);
        } finally {
            hub.close();
        }
    });

    it('explains an empty list when the Hub answers with an error', async () => {
        const { hub, hubUrl } = await startHub((_request, response) => {
            response.writeHead(404);
            response.end();
        });

        try {
            const choices = await G4HubHarnessRunner.getRecorders(hubUrl);

            assert.deepEqual(choices.recorders, []);
            assert.ok(choices.issue.includes('HTTP 404'), choices.issue);
        } finally {
            hub.close();
        }
    });
});

describe('G4HubHarnessRunner run', () => {
    it('posts the contract request, streams the events, and saves the result in the shared layout', async () => {
        // A Hub stand-in that streams a whole recording run in one response.
        const { hub, hubUrl, requests } = await startHub((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            writeEvent(response, { kind: 'run', runId: 'run-1', text: 'Run run-1 started with harness \'claude\'.' });
            writeEvent(response, { kind: 'tool', runId: 'run-1', text: 'g4_StartRecording' });
            writeEvent(response, { kind: 'flow', runId: 'run-1', text: 'Recording rec-1 stopped; its flow is kept for the result.' });
            writeEvent(response, {
                kind: 'completed',
                result: { exitCode: 0, finalMessage: 'Recorded the login.', flows: [{ flow: FLOW, recorder: 'desk', recordingId: 'rec-1' }], harness: 'claude', runId: 'run-1', status: 'completed' },
                runId: 'run-1',
                text: 'Run run-1 ended: completed.'
            });
            response.end();
        });
        const { runsFolder, service } = newServices(hubUrl);

        try {
            const issue = await service.startRun({ harnessName: 'Claude', hubUrl, isHub: true, request: REQUEST, runsFolder });

            await waitForFinish(service);

            // The request went to the run route as the contract shapes it.
            assert.equal(issue, '');
            assert.deepEqual(requests.map((request) => request.line), ['POST /api/v4/g4/harnesses/runs']);
            assert.deepEqual(JSON.parse(requests[0].body), REQUEST);

            // The console shows the run, the tool call, and the kept flow; the result closes the run.
            const { events, scenarios, state } = service.snapshot;

            assert.deepEqual(events.map((event) => event.kind), ['ready', 'tool', 'result']);
            assert.deepEqual([state.isHub, state.hubUrl, state.runId, state.outcome], [true, hubUrl, 'run-1', 'completed']);
            assert.equal(state.message, 'The agent finished: 1 of 1 scenario flows saved.');
            assert.deepEqual(scenarios.map((scenario) => [scenario.name, scenario.recorder, scenario.result, scenario.flowPath]), [
                ['Recording rec-1', 'desk', 'pending', 'scenarios/01-rec-1/flow.json']
            ]);

            // The run folder holds the shared files and the prompt as it was sent.
            const runFolder = state.runFolder;
            const runSummary = JSON.parse(fs.readFileSync(path.join(runFolder, 'run.json'), 'utf8'));
            const transcriptLines = fs.readFileSync(path.join(runFolder, 'events.jsonl'), 'utf8').trim().split('\n');

            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runFolder, 'scenarios', '01-rec-1', 'flow.json'), 'utf8')), FLOW);
            assert.equal(JSON.parse(fs.readFileSync(path.join(runFolder, 'scenarios.json'), 'utf8')).scenarios.length, 1);
            assert.equal(fs.readFileSync(path.join(runFolder, 'final-message.md'), 'utf8'), 'Recorded the login.\n');
            assert.ok(fs.readFileSync(path.join(runFolder, 'brief.md'), 'utf8').includes('Record a login.'));
            assert.deepEqual([runSummary.outcome, runSummary.result.status], ['completed', 'completed']);
            assert.deepEqual(transcriptLines.map((line) => JSON.parse(line).kind), ['run', 'tool', 'flow', 'completed']);
        } finally {
            hub.close();
            fs.rmSync(runsFolder, { force: true, recursive: true });
        }
    });

    it('refuses a run the Hub refuses with the Hub\'s reason, and writes nothing', async () => {
        const { hub, hubUrl } = await startHub((_request, response) => {
            response.writeHead(404, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ errors: { request: ['Recorder \'desk\' is not registered.'] }, status: 404 }));
        });
        const { runsFolder, service } = newServices(hubUrl);

        try {
            const issue = await service.startRun({ harnessName: 'Claude', hubUrl, isHub: true, request: REQUEST, runsFolder });

            assert.equal(issue, 'The G4 Hub does not know a recorder of the run: Recorder \'desk\' is not registered.');
            assert.equal(service.snapshot.state.phase, 'idle');
            assert.deepEqual(fs.readdirSync(runsFolder), []);
        } finally {
            hub.close();
            fs.rmSync(runsFolder, { force: true, recursive: true });
        }
    });

    it('stops the run through the stop route and still saves the flows of the stopped run', async () => {
        // A Hub stand-in whose stream stays open until the stop route ends the run with a stopped result.
        let runStream: http.ServerResponse | undefined;
        const { hub, hubUrl, requests } = await startHub((request, response) => {
            if (request.method === 'DELETE') {
                response.writeHead(204);
                response.end();
                writeEvent(runStream as http.ServerResponse, {
                    kind: 'completed',
                    result: { exitCode: null, flows: [{ flow: FLOW, recordingId: 'rec-1' }], harness: 'claude', runId: 'run-1', status: 'stopped' },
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
        const { runsFolder, service } = newServices(hubUrl);

        try {
            // Start the run, and stop it once its id arrived.
            await service.startRun({ harnessName: 'Claude', hubUrl, isHub: true, request: REQUEST, runsFolder });

            while (service.snapshot.state.runId === '') {
                await new Promise((resolve) => setImmediate(resolve));
            }

            await service.stopRun();
            await waitForFinish(service);

            const { state } = service.snapshot;

            assert.deepEqual(requests.map((request) => request.line), ['POST /api/v4/g4/harnesses/runs', 'DELETE /api/v4/g4/harnesses/runs/run-1']);
            assert.equal(state.outcome, 'stopped');
            assert.equal(state.message, 'The run was stopped: 1 of 1 scenario flows saved.');
            assert.ok(fs.existsSync(path.join(state.runFolder, 'scenarios', '01-rec-1', 'flow.json')));
        } finally {
            hub.close();
            fs.rmSync(runsFolder, { force: true, recursive: true });
        }
    });

    it('ends a run whose stream closes without a result as failed, with the reason', async () => {
        const { hub, hubUrl } = await startHub((_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            writeEvent(response, { kind: 'run', runId: 'run-1', text: 'Run run-1 started.' });
            response.end();
        });
        const { runsFolder, service } = newServices(hubUrl);

        try {
            await service.startRun({ harnessName: 'Claude', hubUrl, isHub: true, request: REQUEST, runsFolder });
            await waitForFinish(service);

            const { state } = service.snapshot;

            assert.equal(state.outcome, 'failed');
            assert.equal(state.message, 'The run failed (the G4 Hub ended the run without a result): 0 of 0 scenario flows saved.');
            assert.equal(JSON.parse(fs.readFileSync(path.join(state.runFolder, 'run.json'), 'utf8')).result.status, 'failed');
        } finally {
            hub.close();
            fs.rmSync(runsFolder, { force: true, recursive: true });
        }
    });
});

// The contracts below are compile-time only, so they follow the tests. Interfaces come before type aliases;
// inside each group a declaration comes before the ones it uses, and A-Z order decides otherwise.

/**
 * A Hub stand-in and what it received.
 */
interface HubStandIn {
    /** The server. */
    hub: http.Server;

    /** Its base URL. */
    hubUrl: string;

    /** Every request it received, in order. */
    requests: ReceivedRequest[];
}

/**
 * One request the Hub stand-in received.
 */
interface ReceivedRequest {
    /** The request body. */
    body: string;

    /** The method and the path, for example "POST /api/v4/g4/harnesses/runs". */
    line: string;
}

/**
 * The run service the tests drive, and the runs folder it writes into.
 */
interface RunServices {
    /** The empty runs folder of the test. */
    runsFolder: string;

    /** The run service, with the Hub runner under test. */
    service: G4AutonomousRunService;
}
