/*
 * Unit tests for the autonomous run settings: defaults, harness entries that cannot run, sandbox
 * detection, list cleaning, and recorder names.
 */
import * as assert from 'node:assert/strict';

import { G4AutonomousSettings } from '../../services/g4-autonomous-settings';

import type { RecorderOptions } from '../../services/g4-recording-service';

/**
 * Wraps autonomous settings in a manifest.
 *
 * @param autonomousSettings - The `settings.autonomousSettings` section.
 * @returns The manifest.
 */
const newManifest = (autonomousSettings: unknown): unknown => ({ settings: { autonomousSettings } });

describe('G4AutonomousSettings', () => {
    it('uses the defaults when the manifest has no autonomous settings, with no time limit', () => {
        const settings = G4AutonomousSettings.resolveAutonomousSettings({});

        assert.deepEqual(settings, { harnesses: [], issues: [], runsFolder: 'autonomous-runs', timeoutMinutes: 0 });
    });

    it('keeps a positive time limit as written, caps it, and reads anything else as no limit', () => {
        // An explicit limit, such as the 60 older projects were created with, is honored.
        assert.equal(G4AutonomousSettings.resolveTimeoutMinutes(60), 60);
        assert.equal(G4AutonomousSettings.resolveTimeoutMinutes(' 90 '), 90);

        // A limit past what a timer can hold is capped, so the timer cannot fire at once.
        assert.equal(G4AutonomousSettings.resolveTimeoutMinutes(1_000_000), 35791);

        // Missing, empty, zero, negative, and unreadable values all mean no limit.
        for (const value of [undefined, null, '', '  ', 0, -5, 'soon', Number.NaN, {}]) {
            assert.equal(G4AutonomousSettings.resolveTimeoutMinutes(value), 0);
        }
    });

    it('resolves a sandbox launcher and a machine executable, with clean model, effort, and environment values', () => {
        const settings = G4AutonomousSettings.resolveAutonomousSettings(newManifest({
            runsFolder: ' runs ',
            timeoutMinutes: 15,
            harnesses: [
                {
                    name: 'Claude sandbox',
                    type: 'Claude',
                    executable: String.raw`E:\partitions\g4-explorer\start-claude.CMD`,
                    models: ['claude-opus-5-5', ' ', 'claude-opus-5-5', 'claude-haiku-4-5'],
                    efforts: ['high', 7],
                    environment: { ' PROVIDER_KEY ': ' key with spaces ', ' ': 'no name', NUMBER: 7 },
                    requiredToolServers: ['g4-uia-recorder']
                },
                { type: 'codex', executable: 'codex.exe', arguments: ['--sandbox', 'danger-full-access'] }
            ]
        }));

        assert.equal(settings.runsFolder, 'runs');
        assert.equal(settings.timeoutMinutes, 15);
        // The removed requiredToolServers field is ignored without an issue.
        assert.deepEqual(settings.issues, []);
        assert.deepEqual(settings.harnesses, [
            {
                arguments: [],
                efforts: ['high'],
                environment: { PROVIDER_KEY: ' key with spaces ' },
                executable: String.raw`E:\partitions\g4-explorer\start-claude.CMD`,
                isSandbox: true,
                models: ['claude-opus-5-5', 'claude-haiku-4-5'],
                name: 'Claude sandbox',
                type: 'claude'
            },
            {
                arguments: ['--sandbox', 'danger-full-access'],
                efforts: [],
                environment: {},
                executable: 'codex.exe',
                isSandbox: false,
                models: [],
                name: 'codex 2',
                type: 'codex'
            }
        ]);
    });

    it('leaves out entries that cannot run and says why', () => {
        const settings = G4AutonomousSettings.resolveAutonomousSettings(newManifest({
            timeoutMinutes: -5,
            harnesses: [
                'claude',
                { name: 'Gemini', type: 'gemini', executable: 'gemini.exe' },
                { name: 'No executable', type: 'claude' },
                { name: 'Twice', type: 'opencode', executable: 'opencode.exe' },
                { name: 'Twice', type: 'codex', executable: 'codex.exe' }
            ]
        }));

        assert.equal(settings.timeoutMinutes, 0);
        assert.deepEqual(settings.harnesses.map((harness) => [harness.name, harness.type]), [['Twice', 'opencode']]);
        assert.deepEqual(settings.issues, [
            'Harness 1 is not an object and was skipped.',
            'Harness 2 has an unknown type "gemini"; use claude, codex, hermes, or opencode.',
            'Harness "No executable" has no executable and was skipped.',
            'Harness "Twice" is listed more than once; only the first entry is used.'
        ]);
    });

    it('names a recorder by its capability label and driver, or by its driver alone', () => {
        const labelled = {
            driverParameters: {
                driver: 'UiaDriver',
                capabilities: { alwaysMatch: { browserName: 'Uia', 'uia:options': { label: 'machine-a' } } }
            }
        } as RecorderOptions;
        const unlabelled = { driverParameters: { driver: 'ChromeDriver' } } as RecorderOptions;
        const unnamed = { driverParameters: {} } as RecorderOptions;

        assert.equal(G4AutonomousSettings.getRecorderName(labelled), 'machine-a (UiaDriver)');
        assert.equal(G4AutonomousSettings.getRecorderName(unlabelled), 'ChromeDriver');
        assert.equal(G4AutonomousSettings.getRecorderName(unnamed), 'Recorder');
    });
});
