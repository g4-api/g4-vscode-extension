/*
 * Unit tests for the autonomous run page data and form logic: every manifest recorder becomes a dropdown choice
 * named by its capability label and driver, recording turned off in the settings is reported, the harnesses reach
 * the page without their executables, and the page's choices become one run request of the shared run contract,
 * whichever runner the "Run from Hub" switch picks.
 */
import * as assert from 'node:assert/strict';

import { ShowAutonomousCommand } from '../../commands/show-autonomous';

import { G4AutonomousSettings } from '../../services/g4-autonomous-settings';

import type { AutonomousSettings } from '../../services/g4-autonomous-settings';
import type { HarnessRunRequest } from '../../services/g4-harness-run-contract';
import type { RecorderOptions } from '../../services/g4-recording-service';

// A manifest with one machine harness that offers models and efforts and carries a provider key.
const MANIFEST = {
    authentication: { token: 'g4-token' },
    settings: {
        autonomousSettings: {
            harnesses: [{
                arguments: ['--permission-mode', 'bypassPermissions'],
                efforts: ['high', 'max'],
                environment: { PROVIDER_KEY: 'provider-secret' },
                executable: String.raw`C:\agents\start-claude.cmd`,
                models: ['claude-opus-5-5'],
                name: 'Claude',
                type: 'claude'
            }]
        }
    }
};

// The page's choices for a recording run with the manifest's harness.
const RUN = {
    harness: 'Claude',
    hubExecutable: '',
    isRecording: true,
    isRunFromHub: false,
    model: 'claude-opus-5-5',
    prompt: 'Record a login.',
    reasoningEffort: 'max',
    recorders: ['machine-a (UiaDriver)', '  '],
    timeLimit: '30'
};

/**
 * Builds the page data through the command's private builder, the way the command calls it, with the
 * settings resolved from the same manifest.
 *
 * @param manifest - The manifest snapshot.
 * @param recorders - The recorders resolved from the manifest.
 * @returns The page data.
 */
const getAutonomousData = (manifest: unknown, recorders: RecorderOptions[]): PageData =>
    (ShowAutonomousCommand as unknown as {
        getAutonomousData: (manifest: unknown, recorders: RecorderOptions[], settings: AutonomousSettings) => PageData;
    }).getAutonomousData(manifest, recorders, G4AutonomousSettings.resolveAutonomousSettings(manifest));

/**
 * Builds a recorder with the given endpoint, state, and driver parameters and nothing else that
 * affects its choice.
 *
 * @param baseUrl - The recorder endpoint.
 * @param isEnabled - Whether the recorder is enabled in the manifest.
 * @param driverParameters - The recorder driver parameters.
 * @returns The recorder.
 */
const newRecorder = (baseUrl: string, isEnabled: boolean, driverParameters: unknown): RecorderOptions =>
    ({ baseUrl, enabled: isEnabled, driverParameters } as RecorderOptions);

/**
 * Builds the run request through the command's private form logic, with the settings of the given manifest.
 *
 * @param run - The page's run choices.
 * @param manifest - The manifest snapshot.
 * @returns What the form logic built.
 */
const newRunRequest = (run: unknown, manifest: any = MANIFEST): RunRequestBuild =>
    (ShowAutonomousCommand as unknown as {
        newRunRequest: (options: { authentication: unknown, run: unknown, settings: AutonomousSettings }) => RunRequestBuild;
    }).newRunRequest({ authentication: manifest.authentication, run, settings: G4AutonomousSettings.resolveAutonomousSettings(manifest) });

describe('ShowAutonomousCommand page data', () => {
    it('names a recorder by its capability label and driver, chosen by that name, with the endpoint as hint', () => {
        const recorder = newRecorder('http://localhost:9955', true, {
            driver: 'UiaDriver',
            capabilities: { alwaysMatch: { browserName: 'Uia', 'uia:options': { label: 'machine-a' } } }
        });

        const data = getAutonomousData({}, [recorder]);

        assert.deepEqual(data.recorders, [{
            hint: 'http://localhost:9955',
            isPicked: true,
            text: 'machine-a (UiaDriver)',
            value: 'machine-a (UiaDriver)'
        }]);
    });

    it('lists a disabled recorder unpicked, named by its driver when it has no label', () => {
        const recorder = newRecorder('http://localhost:9956', false, { driver: 'ChromeDriver' });

        const data = getAutonomousData({}, [recorder]);

        assert.equal(data.recorders[0].text, 'ChromeDriver');
        assert.equal(data.recorders[0].isPicked, false);
    });

    it('names a recorder without a driver generically', () => {
        const recorder = newRecorder('http://localhost:9957', true, undefined);

        const data = getAutonomousData({}, [recorder]);

        assert.equal(data.recorders[0].text, 'Recorder');
    });

    it('reports recording as off only when the settings turn it off', () => {
        const disabledManifest = { settings: { recorderSettings: { enabled: false } } };

        assert.equal(getAutonomousData({}, []).isRecordingEnabled, true);
        assert.equal(getAutonomousData(disabledManifest, []).isRecordingEnabled, false);
    });

    it('lists the harnesses with their choices and issues, but not their executables', () => {
        const manifest = {
            settings: {
                autonomousSettings: {
                    harnesses: [
                        { name: 'Claude sandbox', type: 'claude', executable: 'start-claude.cmd', models: ['claude-opus-5-5'], efforts: ['high'] },
                        { name: 'Broken', type: 'claude' }
                    ]
                }
            }
        };

        const data = getAutonomousData(manifest, []);

        assert.deepEqual(data.harnesses, [{
            efforts: ['high'],
            isSandbox: true,
            models: ['claude-opus-5-5'],
            name: 'Claude sandbox',
            type: 'claude'
        }]);
        assert.deepEqual(data.harnessIssues, ['Harness "Broken" has no executable and was skipped.']);
    });
});

describe('ShowAutonomousCommand run request', () => {
    it('builds the contract request of a run on this machine from the harness settings and the page\'s choices', () => {
        const build = newRunRequest(RUN);

        assert.deepEqual([build.issue, build.harnessName, build.isHub], ['', 'Claude', false]);
        assert.deepEqual(build.request, {
            harness: {
                arguments: ['--permission-mode', 'bypassPermissions'],
                effort: 'max',
                environment: { PROVIDER_KEY: 'provider-secret' },
                executable: String.raw`C:\agents\start-claude.cmd`,
                model: 'claude-opus-5-5',
                type: 'claude'
            },
            prompt: 'Record a login.',
            recorders: ['machine-a (UiaDriver)'],
            recording: { authentication: { token: 'g4-token' } },
            timeoutMinutes: 30
        });
    });

    it('builds the same request for the Hub, sending the Hub executable instead of the local path', () => {
        const local = newRunRequest(RUN).request as HarnessRunRequest;
        const hub = newRunRequest({ ...RUN, hubExecutable: ' claude ', isRunFromHub: true, recorders: ['desk'] });
        const hubDefault = newRunRequest({ ...RUN, isRunFromHub: true, recorders: ['desk'] });

        assert.equal(hub.isHub, true);
        assert.deepEqual(hub.request, { ...local, harness: { ...local.harness, executable: 'claude' }, recorders: ['desk'] });
        assert.equal(hubDefault.request?.harness.executable, '');
        assert.ok(!JSON.stringify(hubDefault.request).includes('start-claude.cmd'));
    });

    it('sends no recorders and no authentication for a session that records nothing, and no limit for an empty box', () => {
        const build = newRunRequest({ ...RUN, isRecording: false, timeLimit: '' });

        assert.deepEqual(build.request?.recorders, []);
        assert.equal(build.request && 'recording' in build.request, false);
        assert.equal(build.request?.timeoutMinutes, 0);
    });

    it('refuses what the settings do not offer, a recording run without recorders, and an unreadable time limit', () => {
        assert.equal(newRunRequest({ ...RUN, harness: 'Gemini' }).issue, 'The harness "Gemini" is not configured in the G4 settings.');
        assert.equal(newRunRequest({ ...RUN, model: 'gpt-5' }).issue, 'The model "gpt-5" is not offered by the harness "Claude".');
        assert.equal(newRunRequest({ ...RUN, reasoningEffort: 'low' }).issue, 'The effort "low" is not offered by the harness "Claude".');
        assert.equal(newRunRequest({ ...RUN, recorders: [] }).issue, 'Pick at least one recorder, or switch off Record Scenarios to run the agent only.');
        assert.equal(newRunRequest({ ...RUN, timeLimit: 'soon' }).issue, 'The time limit must be a number of minutes, or empty for no limit.');
        assert.equal(newRunRequest(null).issue, 'The harness "" is not configured in the G4 settings.');
    });
});

// The contracts below are compile-time only, so they follow the tests. Interfaces come before type aliases;
// inside each group a declaration comes before the ones it uses, and A-Z order decides otherwise.

/**
 * The page data the tests read; a copy of the command's private contract, limited to what is asserted.
 */
interface PageData {
    /** Why harness entries were left out. */
    harnessIssues: string[];

    /** The harnesses offered to the page. */
    harnesses: { efforts: string[], isSandbox: boolean, models: string[], name: string, type: string }[];

    /** Whether recording is on in the settings. */
    isRecordingEnabled: boolean;

    /** One choice per manifest recorder. */
    recorders: { hint: string, isPicked: boolean, text: string, value: string }[];
}

/**
 * What the form logic built; a copy of the command's private contract.
 */
interface RunRequestBuild {
    /** The harness name of the settings. */
    harnessName?: string;

    /** Whether the Hub runs the run. */
    isHub?: boolean;

    /** Why no request was built; empty when one was. */
    issue: string;

    /** The run request. */
    request?: HarnessRunRequest;
}
