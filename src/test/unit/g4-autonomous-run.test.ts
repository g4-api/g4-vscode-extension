/*
 * Unit tests for the parts of an autonomous run that need no agent: the brief the agent receives, the local
 * runner's reading of the recorder helper's ledger into run events and into the run result's flows, and the run
 * service that reads only the shared run contract (the events, the result, and the shared run folder files).
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { G4AutonomousBrief } from '../../services/g4-autonomous-brief';
import { G4AutonomousLocalRunner } from '../../services/g4-autonomous-local-runner';
import { G4AutonomousRunService } from '../../services/g4-autonomous-run-service';

import type { AddressInfo } from 'node:net';

import type { AutonomousAgentEvent } from '../../services/g4-autonomous-harness';
import type {
    HarnessFlow,
    HarnessRunEvent,
    HarnessRunRequest,
    HarnessRunResult,
    HarnessRunStartOptions
} from '../../services/g4-harness-run-contract';

// The flow a recording returned: one stage, one job, two rules.
const FLOW = { stages: [{ jobs: [{ rules: [{ pluginName: 'InvokeClick' }, { pluginName: 'SendKeys' }] }] }] };

// A recording request on this machine with one recorder and a provider key in the harness environment.
const REQUEST: HarnessRunRequest = {
    harness: { arguments: [], effort: '', environment: { PROVIDER_KEY: 'provider-secret' }, executable: 'claude', model: '', type: 'claude' },
    prompt: 'Record a login.',
    recorders: ['desk (UiaDriver)'],
    recording: { authentication: { token: 'g4-token' } },
    timeoutMinutes: 0
};

/**
 * Creates a local runner with a stand-in logger and recording service, whose events are collected.
 *
 * @param request - The request the runner's run was started with.
 * @returns The runner's internals and the events it reported.
 */
const newLocalRunner = (request: HarnessRunRequest = REQUEST): LocalRunnerHarness => {
    // Stand in for the logger and the recording service, so no host is needed.
    const logger = { error: () => undefined, information: () => undefined, warning: () => undefined };
    const runner = new G4AutonomousLocalRunner({ logger, recordingService: { isRecording: false } } as any);
    const internals = runner as unknown as LocalRunnerInternals;
    const events: HarnessRunEvent[] = [];

    // Inject the run the runner holds once it accepted a request.
    internals._onEvent = (event) => events.push(event);
    internals._request = request;
    internals._runId = 'run-1';

    return { events, internals };
};

/**
 * Creates a run service whose local runner plays the given run, and an empty runs folder.
 *
 * @param playRun - Plays the run: receives the start options and returns the start answer.
 * @returns The service, the requests the runner received, and the runs folder.
 */
const newRunService = (playRun: (options: HarnessRunStartOptions) => Promise<string>): RunServiceHarness => {
    // Stand in for the logger, and for the runner with a script that records each request it gets.
    const logger = { error: () => undefined, information: () => undefined, warning: () => undefined } as any;
    const requests: HarnessRunRequest[] = [];
    const runner = {
        start: async (options: HarnessRunStartOptions) => {
            requests.push(options.request);

            return playRun(options);
        },
        stop: async () => undefined
    };
    const service = new G4AutonomousRunService({ hubRunner: runner, localRunner: runner, logger });
    const runsFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-autonomous-runs-'));

    return { requests, runsFolder, service };
};

describe('G4AutonomousBrief', () => {
    it('puts the prompt first and spells out every helper command with the absolute helper path', () => {
        const runFolder = String.raw`E:\project\autonomous-runs\20261028-101500`;
        const brief = G4AutonomousBrief.getBriefText({
            isRecording: true,
            prompt: '  Record two scenarios: create and approve a purchase order.  ',
            recorderNames: ['machine-a (UiaDriver) at http://localhost:9955'],
            runFolder
        });
        const helperCommand = `powershell -NoProfile -ExecutionPolicy Bypass -File "${path.join(runFolder, 'g4-recorder.ps1')}"`;

        assert.ok(brief.indexOf('Record two scenarios') < brief.indexOf('## Recording rules'));
        assert.ok(brief.includes('- machine-a (UiaDriver) at http://localhost:9955'));

        for (const action of ['plan', 'start', 'stop', 'result', 'status']) {
            assert.ok(brief.includes(`${helperCommand} -Action ${action}`), `the brief explains the ${action} action`);
        }
    });

    it('points the agent at the G4 visual skills and screen tools, and to search for them first', () => {
        const brief = G4AutonomousBrief.getBriefText({ isRecording: true, prompt: 'Record one scenario.', recorderNames: [], runFolder: 'E:/run' });

        assert.ok(brief.includes('## Seeing and controlling the screen'));
        assert.ok(brief.includes('g4-visual-observe') && brief.includes('g4-visual-ground'));
        assert.ok(brief.includes('GetScreenshot, ConvertScreenshotPoint, MovePointer, and ResolveGroundedElement'));
        assert.ok(brief.includes('search your tools'));
        assert.ok(brief.indexOf('## Seeing and controlling the screen') < brief.indexOf('## Ground rules'));
    });

    it('gives a harness-only session the task, the screen tools, and the ground rules, without recording rules', () => {
        const brief = G4AutonomousBrief.getBriefText({ isRecording: false, prompt: 'Check the order screen.', recorderNames: [], runFolder: 'E:/run' });

        // The session keeps the task, its folder, the screen tools, and the ground rules.
        assert.ok(brief.includes('Check the order screen.'));
        assert.ok(brief.includes('Nothing is recorded in this session.'));
        assert.ok(brief.includes('`E:/run`'));
        assert.ok(brief.includes('## Seeing and controlling the screen') && brief.includes('## Ground rules'));

        // Nothing about recorders, the helper, or the recording authentication reaches the agent.
        for (const recordingText of ['## Recording rules', 'g4-recorder.ps1', 'recorders capture', 'G4_AUTONOMOUS_AUTHENTICATION', 'no recording is open']) {
            assert.ok(!brief.includes(recordingText), `the session brief leaves out "${recordingText}"`);
        }
    });
});

describe('G4AutonomousLocalRunner agent events', () => {
    // What a Claude Code init reports when the recorder's tool server did not connect.
    const inventory = {
        skillCount: 36,
        toolCount: 48,
        toolServers: [{ name: 'g4', status: 'connected' }, { name: 'g4-uia-recorder', status: 'failed' }]
    };

    it('reports what Claude Code started with once, a tool server that did not connect included, and keeps running', () => {
        const { events, internals } = newLocalRunner();

        internals.addAgentEvent({ inventory, kind: 'ready', text: '' });
        internals.addAgentEvent({ inventory, kind: 'ready', text: '' });

        assert.deepEqual(events.map((event) => [event.kind, event.runId, event.text]), [
            ['ready', 'run-1', 'Agent ready: 48 tools, 36 skills. Tool servers: g4 connected, g4-uia-recorder failed.']
        ]);
        assert.equal(internals.getStatus(0, ''), 'completed');
    });

    it('reports the session, and announces a harness that does not report its tools on its first session', () => {
        const { events, internals } = newLocalRunner({ ...REQUEST, harness: { ...REQUEST.harness, type: 'codex' } });

        internals.addAgentEvent({ kind: 'session', text: 'thread-1' });

        assert.deepEqual(events.map((event) => [event.kind, event.text]), [
            ['session', 'thread-1'],
            ['ready', 'Agent ready. This harness does not report its tools.']
        ]);
    });

    it('keeps the model a Hermes start names', () => {
        const { events, internals } = newLocalRunner({ ...REQUEST, harness: { ...REQUEST.harness, type: 'hermes' } });

        internals.addAgentEvent({ kind: 'ready', text: 'Agent ready: model nvidia/nemotron-3-ultra-550b-a55b.' });

        assert.deepEqual(events.map((event) => event.text), [
            'Agent ready: model nvidia/nemotron-3-ultra-550b-a55b. This harness does not report its tools.'
        ]);
    });

    it('keeps the errors for the result and passes the text, tool, and result events on', () => {
        const { events, internals } = newLocalRunner();

        internals.addAgentEvent({ kind: 'tool', text: 'Bash' });
        internals.addAgentEvent({ kind: 'error', text: 'The tool failed.' });
        internals.addAgentEvent({ kind: 'text', text: '' });
        internals.addAgentEvent({ fullText: 'Could not log in.', isError: true, kind: 'result', text: 'Could not log in.' });

        assert.deepEqual(events.map((event) => event.kind), ['tool', 'error', 'result']);
        assert.deepEqual(internals._errors, ['The tool failed.']);
        assert.equal(internals.getStatus(0, ''), 'failed');
        assert.equal(internals.getFailureReason(0), 'Could not log in.');
    });
});

describe('G4AutonomousLocalRunner ledger', () => {
    it('reads the ledger the recorder helper writes, byte order mark included', () => {
        const ledgerScenario = {
            error: '',
            flowPath: 'scenarios/01-create-po/flow.json',
            folder: 'scenarios/01-create-po',
            index: 1,
            name: 'Create PO',
            note: 'All good',
            recording: 'saved',
            result: 'passed',
            ruleCount: 12,
            sessionId: 'session-1',
            startedAt: '2026-10-28T19:10:41Z',
            stoppedAt: '2026-10-28T19:10:52Z'
        };
        const ledgerText = '﻿' + JSON.stringify({ version: 1, scenarios: [ledgerScenario] });

        assert.deepEqual(G4AutonomousLocalRunner.convertFromLedgerText(ledgerText), [ledgerScenario]);
    });

    it('narrows a hand-edited ledger and yields nothing for one that is not JSON', () => {
        const scenarios = G4AutonomousLocalRunner.convertFromLedgerText(JSON.stringify({
            scenarios: [{ name: { nested: true }, ruleCount: 'many' }, null, 'text']
        }));

        assert.deepEqual(scenarios.map((scenario) => [scenario.index, scenario.name, scenario.recording, scenario.result, scenario.ruleCount]), [
            [1, '', 'planned', 'pending', 0]
        ]);
        assert.deepEqual(G4AutonomousLocalRunner.convertFromLedgerText('{ half a ledger'), []);
    });

    it('builds the result\'s flows from the recorded scenarios, in folder order, with the ledger\'s name, verdict, and note', () => {
        const scenarios = G4AutonomousLocalRunner.convertFromLedgerText(JSON.stringify({
            scenarios: [
                { index: 1, name: 'Planned only', folder: '', recording: 'planned', result: 'skipped', sessionId: '' },
                { index: 2, name: 'Login', folder: 'scenarios/02-login', flowPath: 'scenarios/02-login/flow.json', recording: 'saved', result: 'passed', note: 'ok', sessionId: 'rec-2' },
                { index: 3, name: 'Logout', folder: 'scenarios/01-logout', recording: 'empty', result: 'pending', sessionId: 'rec-1' },
                { index: 4, name: 'Refused', folder: '', recording: 'failed', sessionId: '' }
            ]
        }));
        const flows = G4AutonomousLocalRunner.convertToFlows({
            flowTexts: { 'scenarios/02-login/flow.json': JSON.stringify(FLOW) },
            recorderName: 'desk (UiaDriver)',
            scenarios
        });

        assert.deepEqual(flows, [
            { flow: null, name: 'Logout', note: '', recorder: 'desk (UiaDriver)', recordingId: 'rec-1', result: '' },
            { flow: FLOW, name: 'Login', note: 'ok', recorder: 'desk (UiaDriver)', recordingId: 'rec-2', result: 'passed' }
        ]);
    });

    it('reads every saved flow.json of the final ledger into the result, and none outside the run folder', async () => {
        const runFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-autonomous-run-'));
        const ledger = {
            version: 1,
            scenarios: [
                { index: 1, name: 'Login', folder: 'scenarios/01-login', flowPath: 'scenarios/01-login/flow.json', recording: 'saved', result: 'passed', sessionId: 'rec-1' },
                { index: 2, name: 'Escape', folder: 'scenarios/02-escape', flowPath: '../outside.json', recording: 'saved', result: 'failed', sessionId: 'rec-2' }
            ]
        };

        fs.mkdirSync(path.join(runFolder, 'scenarios', '01-login'), { recursive: true });
        fs.writeFileSync(path.join(runFolder, 'scenarios', '01-login', 'flow.json'), JSON.stringify(FLOW));
        fs.writeFileSync(path.join(runFolder, 'ledger.json'), JSON.stringify(ledger));

        const { internals } = newLocalRunner({ ...REQUEST, recorders: ['desk (UiaDriver)', 'browser'] });

        internals._runFolder = runFolder;

        try {
            const flows = await internals.readFlows();

            // Several recorders record every scenario together, so no single recorder is named.
            assert.deepEqual(flows.map((flowEntry) => [flowEntry.name, flowEntry.result, flowEntry.recorder, flowEntry.flow]), [
                ['Login', 'passed', '', FLOW],
                ['Escape', 'failed', '', null]
            ]);
        } finally {
            fs.rmSync(runFolder, { force: true, recursive: true });
        }
    });

    it('reports each recording that stopped as one flow event, however often the ledger is read', async () => {
        const runFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-autonomous-run-'));
        const ledger = {
            version: 1,
            scenarios: [
                { index: 1, name: 'Login', folder: 'scenarios/01-login', flowPath: 'scenarios/01-login/flow.json', recording: 'saved', ruleCount: 2, sessionId: 'rec-1', stoppedAt: '2026-12-03T10:00:00Z' },
                { index: 2, name: 'Logout', folder: 'scenarios/02-logout', recording: 'recording', sessionId: 'rec-2', stoppedAt: '' }
            ]
        };
        const { events, internals } = newLocalRunner();

        fs.writeFileSync(path.join(runFolder, 'ledger.json'), JSON.stringify(ledger));
        internals._runFolder = runFolder;

        try {
            await internals.readLedger();
            internals._ledgerText = '';
            await internals.readLedger();

            assert.deepEqual(events.map((event) => [event.kind, event.text]), [
                ['flow', 'Scenario \'Login\' stopped: 2 actions saved (recording rec-1).']
            ]);
        } finally {
            fs.rmSync(runFolder, { force: true, recursive: true });
        }
    });
});

describe('G4AutonomousRunService', () => {
    // The result a run completes with: a passed scenario with a flow, and an empty recording the runner did not name.
    const RESULT: HarnessRunResult = {
        durationMilliseconds: 1200,
        errors: [],
        exitCode: 0,
        finalMessage: 'Recorded two scenarios.',
        flows: [
            { flow: FLOW, name: 'Create a purchase order / v2!', note: 'ok', recorder: 'desk', recordingId: 'rec-1', result: 'passed' },
            { flow: null, name: '', note: '', recorder: '', recordingId: '../rec 2', result: '' }
        ],
        harness: 'claude',
        runId: 'run-1',
        status: 'completed'
    };

    it('lays out the shared files of a result: one folder per flow named as the helper names it, then run.json', () => {
        const runFiles = G4AutonomousRunService.getRunFiles({ result: RESULT, state: { harnessName: 'Claude' } });

        assert.deepEqual(runFiles.files.map((file) => file.relativePath), [
            'scenarios/01-create-a-purchase-order-v2/flow.json',
            'scenarios.json',
            'final-message.md',
            'run.json'
        ]);
        assert.deepEqual(runFiles.scenarios.map((scenario) => [scenario.name, scenario.recording, scenario.result, scenario.folder, scenario.ruleCount]), [
            ['Create a purchase order / v2!', 'saved', 'passed', 'scenarios/01-create-a-purchase-order-v2', 2],
            ['Recording ../rec 2', 'empty', 'pending', 'scenarios/02-rec-2', 0]
        ]);

        // The flow is kept as the result carried it, and run.json counts the scenarios by their verdicts.
        const runSummary = JSON.parse(runFiles.files[3].text);

        assert.deepEqual(JSON.parse(runFiles.files[0].text), FLOW);
        assert.deepEqual(runSummary.scenarios, { failed: 0, passed: 1, saved: 1, total: 2 });
        assert.deepEqual([runSummary.harnessName, runSummary.result.status, runSummary.exitCode], ['Claude', 'completed', 0]);
    });

    it('names a scenario folder with the helper\'s rules: folded, cut to 40 characters, never empty', () => {
        const flows: HarnessFlow[] = ['Ünïcode only', `${'A'.repeat(39)} tail`, '!!!'].map((name, position) => ({
            flow: null,
            name,
            note: '',
            recorder: '',
            recordingId: `rec-${position}`,
            result: ''
        }));

        assert.deepEqual(G4AutonomousRunService.convertToScenarios(flows).map((scenario) => scenario.folder), [
            'scenarios/01-n-code-only',
            `scenarios/02-${'a'.repeat(39)}`,
            'scenarios/03-scenario'
        ]);
    });

    it('words the outcome of a recording run and of a session that records nothing', () => {
        const getMessage = (outcome: HarnessRunResult['status'], isRecording: boolean, reason = ''): string =>
            G4AutonomousRunService.getOutcomeMessage({ isRecording, outcome, reason, savedCount: 1, totalCount: 2 });

        assert.equal(getMessage('completed', true), 'The agent finished: 1 of 2 scenario flows saved.');
        assert.equal(getMessage('stopped', false), 'The session was stopped.');
        assert.equal(getMessage('timedOut', false), 'The session reached its time limit and was stopped.');
        assert.equal(getMessage('failed', false, 'the agent exited with code 1'), 'The session failed (the agent exited with code 1).');
        assert.equal(getMessage('failed', true), 'The run failed (no reason was given): 1 of 2 scenario flows saved.');
    });

    it('shows the contract events of a run, a stopped recording at once, and saves the result in the run folder', async () => {
        // A runner stand-in that plays the start of a run once it opened the folder.
        const startEvents: [HarnessRunEvent['kind'], string][] = [
            ['run', 'Run run-1 started.'],
            ['session', 'session-7'],
            ['tool', 'Bash'],
            ['flow', 'Scenario \'Login\' stopped.'],
            ['result', 'Done.']
        ];
        const { requests, runsFolder, service } = newRunService(async ({ onEvent, openRunFolder }) => {
            await openRunFolder();
            startEvents.forEach(([kind, text]) => onEvent({ kind, runId: 'run-1', text }));

            return '';
        });
        const phases: string[] = [];

        service.addListener((change) => {
            if (change.kind === 'state' && phases.at(-1) !== change.state.phase) {
                phases.push(change.state.phase);
            }
        });

        try {
            const issue = await service.startRun({ harnessName: 'Claude', hubUrl: 'http://hub:9944', isHub: false, request: REQUEST, runsFolder });

            // The request reached the runner unchanged, and the stopped recording shows before the result.
            assert.equal(issue, '');
            assert.deepEqual(requests, [REQUEST]);
            assert.deepEqual(service.snapshot.scenarios.map((scenario) => [scenario.name, scenario.recording, scenario.note]), [
                ['Recording 1', 'stopped', 'Scenario \'Login\' stopped.']
            ]);
            assert.deepEqual(service.snapshot.events.map((event) => event.kind), ['ready', 'tool', 'result', 'result']);

            // The completed event ends the run with its result.
            const addEvent = (service as unknown as { addEvent: (event: HarnessRunEvent) => void }).addEvent.bind(service);

            addEvent({ kind: 'completed', result: RESULT, runId: 'run-1', text: 'Run run-1 ended: completed.' });
            await (service as unknown as { _whenFinished: Promise<void> })._whenFinished;

            const { scenarios, state } = service.snapshot;
            const transcriptText = fs.readFileSync(path.join(state.runFolder, 'events.jsonl'), 'utf8');

            assert.deepEqual([state.phase, state.outcome, state.runId, state.sessionId, state.isHub, state.hubUrl], ['finished', 'completed', 'run-1', 'session-7', false, '']);
            assert.deepEqual(phases, ['starting', 'running', 'finished']);
            assert.deepEqual(scenarios.map((scenario) => scenario.name), ['Create a purchase order / v2!', 'Recording ../rec 2']);
            assert.ok(fs.existsSync(path.join(state.runFolder, 'scenarios', '01-create-a-purchase-order-v2', 'flow.json')));
            assert.equal(transcriptText.trim().split('\n').length, 6);

            // Neither the harness environment nor the G4 authentication reaches the run folder.
            assert.equal(transcriptText.includes('provider-secret') || transcriptText.includes('g4-token'), false);
            assert.equal(fs.readFileSync(path.join(state.runFolder, 'run.json'), 'utf8').includes('provider-secret'), false);
        } finally {
            fs.rmSync(runsFolder, { force: true, recursive: true });
        }
    });

    it('returns a refused run to the form with the runner\'s reason, writing nothing, and refuses a run without a workspace', async () => {
        const { runsFolder, service } = newRunService(async () => 'A harness run needs a prompt.');
        const start = { harnessName: 'Claude', hubUrl: '', isHub: false, request: REQUEST, runsFolder };

        try {
            assert.equal(await service.startRun(start), 'A harness run needs a prompt.');
            assert.deepEqual([service.snapshot.state.phase, service.snapshot.state.message], ['idle', 'A harness run needs a prompt.']);
            assert.deepEqual(fs.readdirSync(runsFolder), []);
            assert.ok((await service.startRun({ ...start, runsFolder: '' })).includes('project folder'));
        } finally {
            fs.rmSync(runsFolder, { force: true, recursive: true });
        }
    });
});

describe('G4AutonomousLocalRunner closing a run', () => {
    it('stops a recording the agent left open, saves what it captured, and marks the scenario aborted', async () => {
        // A Hub stand-in that answers the stop of the open session with a one-rule flow.
        const stoppedSessions: string[] = [];
        const hub = http.createServer((request, response) => {
            stoppedSessions.push(request.url ?? '');
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ stages: [{ jobs: [{ rules: [{ pluginName: 'Click' }] }] }] }));
        });

        await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));

        const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
        const runFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-autonomous-run-'));
        const ledger = {
            version: 1,
            scenarios: [
                { index: 1, name: 'Saved', folder: 'scenarios/01-saved', recording: 'saved', result: 'passed', sessionId: 'session-1' },
                { index: 2, name: 'Open', folder: 'scenarios/02-open', recording: 'recording', result: 'pending', sessionId: 'session-2' }
            ]
        };

        fs.writeFileSync(path.join(runFolder, 'ledger.json'), JSON.stringify(ledger));

        // The runner only needs a logger, a recording service, and its run folder to close a run.
        const { events, internals } = newLocalRunner();

        internals._runFolder = runFolder;

        try {
            await internals.closeOpenRecordings(hubUrl);
            await internals.readLedger();

            const scenarios = G4AutonomousLocalRunner.convertFromLedgerText(fs.readFileSync(path.join(runFolder, 'ledger.json'), 'utf8'));
            const flow = JSON.parse(fs.readFileSync(path.join(runFolder, 'scenarios', '02-open', 'flow.json'), 'utf8'));

            assert.deepEqual(stoppedSessions, ['/api/v4/g4/recordings/session-2/stop']);
            assert.deepEqual(scenarios.map((scenario) => [scenario.name, scenario.recording, scenario.flowPath]), [
                ['Saved', 'saved', ''],
                ['Open', 'aborted', 'scenarios/02-open/flow.json']
            ]);
            assert.equal(flow.stages[0].jobs[0].rules.length, 1);

            // The closed recording is reported as a stopped recording with its flow.
            assert.deepEqual(events.map((event) => event.kind), ['flow']);
            assert.ok(events[0].text.startsWith('Scenario \'Open\' stopped: 0 actions saved'), events[0].text);
        } finally {
            hub.close();
            fs.rmSync(runFolder, { force: true, recursive: true });
        }
    });

    it('removes the actions and DOM context the recording request excludes from a recording it closes', async () => {
        // A Hub stand-in: the stop answers a Chromium job with a SubmitForm, the status maps that job to its recorder.
        const requestedUrls: string[] = [];
        const hub = http.createServer((request, response) => {
            requestedUrls.push(`${request.method} ${request.url}`);
            const isStop = (request.url ?? '').endsWith('/stop');
            const answer = isStop
                ? { stages: [{ jobs: [{ rules: [{ pluginName: 'InvokeClick', capabilities: { domContext: 'PGEvPg==' } }, { pluginName: 'SubmitForm' }, { pluginName: 'CloseBrowser' }] }] }] }
                : { id: 'session-1', jobs: [{ baseUrl: 'http://localhost:9956', id: 'job-1', index: 0 }] };

            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify(answer));
        });

        await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));

        // The run folder holds the open scenario and the request with the recorder's exclusion, as written at start.
        const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
        const runFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-autonomous-run-'));
        const ledger = {
            version: 1,
            scenarios: [{ index: 1, name: 'Login', folder: 'scenarios/01-login', recording: 'recording', result: 'pending', sessionId: 'session-1' }]
        };
        const recordingRequest = {
            hubUrl,
            request: { recorders: [] },
            recorderEventFilters: [{ baseUrl: 'http://localhost:9956', excludeEvents: [{ name: 'SubmitForm' }] }]
        };

        fs.writeFileSync(path.join(runFolder, 'ledger.json'), JSON.stringify(ledger));
        fs.writeFileSync(path.join(runFolder, 'recording-request.json'), JSON.stringify(recordingRequest));

        const { internals } = newLocalRunner();

        internals._runFolder = runFolder;

        try {
            await internals.closeOpenRecordings(hubUrl);

            const flow = JSON.parse(fs.readFileSync(path.join(runFolder, 'scenarios', '01-login', 'flow.json'), 'utf8'));

            assert.deepEqual(requestedUrls, [
                'POST /api/v4/g4/recordings/session-1/stop',
                'GET /api/v4/g4/recordings/session-1'
            ]);
            assert.deepEqual(flow.stages[0].jobs[0].rules.map((rule: any) => rule.pluginName), ['InvokeClick', 'CloseBrowser']);

            // A request without excludeDomContext leaves the context out, like a manifest without the setting.
            assert.equal('capabilities' in flow.stages[0].jobs[0].rules[0], false);
        } finally {
            hub.close();
            fs.rmSync(runFolder, { force: true, recursive: true });
        }
    });
});

// The contracts below are compile-time only, so they follow the tests. Interfaces come before type
// aliases; inside each group a declaration comes before the ones it uses, and A-Z order decides otherwise.

/**
 * A local runner prepared by the tests, with its internals and the events it reported.
 */
interface LocalRunnerHarness {
    /** One entry per run event the runner reported. */
    events: HarnessRunEvent[];

    /** The runner's private members the tests drive. */
    internals: LocalRunnerInternals;
}

/**
 * The private members of the local runner the tests reach; a partial view, since the tests drive only the event
 * reading, the ledger reading, and the closing of open recordings.
 */
interface LocalRunnerInternals {
    /** The errors kept for the result. */
    _errors: string[];

    /** The ledger text last read. */
    _ledgerText: string;

    /** Receives the run's events. */
    _onEvent: (event: HarnessRunEvent) => void;

    /** The run request. */
    _request: HarnessRunRequest;

    /** The run folder. */
    _runFolder: string;

    /** The run id. */
    _runId: string;

    /** Turns one agent event into run events. */
    addAgentEvent: (event: AutonomousAgentEvent) => void;

    /** Stops the recordings the agent left open. */
    closeOpenRecordings: (hubUrl: string) => Promise<void>;

    /** Explains why the agent failed. */
    getFailureReason: (exitCode: number | null) => string;

    /** Decides how the run ended. */
    getStatus: (exitCode: number | null, startFailure: string) => string;

    /** Reads the result's flows from the final ledger. */
    readFlows: () => Promise<HarnessFlow[]>;

    /** Reads the ledger and reports the stopped recordings. */
    readLedger: () => Promise<void>;
}

/**
 * A run service prepared by the tests, with what its runner received and where it writes.
 */
interface RunServiceHarness {
    /** Each request the runner stand-in received. */
    requests: HarnessRunRequest[];

    /** The empty runs folder of the test. */
    runsFolder: string;

    /** The run service. */
    service: G4AutonomousRunService;
}
