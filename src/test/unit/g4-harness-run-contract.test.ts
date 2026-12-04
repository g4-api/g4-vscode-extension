/*
 * Unit tests for the shared run contract: the request check the local runner applies with the Hub's own error
 * texts, the executable search it shares with the Hub, and the narrowing of a run result read from JSON.
 */
import * as assert from 'node:assert/strict';
import * as path from 'node:path';

import { G4HarnessRunContract } from '../../services/g4-harness-run-contract';

import type {
    HarnessRequestCheckOptions,
    HarnessRunRequest
} from '../../services/g4-harness-run-contract';

// A folder on the search path of the tests; resolved, so it is absolute on every platform.
const TOOLS_FOLDER = path.resolve('tools');

// The files that exist for the tests: a launcher with a folder, and the claude command on the search path.
const EXISTING_FILES = new Set([path.resolve('partitions', 'start-claude.cmd'), path.join(TOOLS_FOLDER, 'claude.cmd')]);

// The request check of a machine with two registered recorders and the claude command on its PATH.
const CHECK_OPTIONS: HarnessRequestCheckOptions = {
    placeText: 'this machine',
    recorderNames: ['desk (UiaDriver)', 'browser'],
    searchExtensions: ['.exe', '.cmd'],
    searchFolders: [TOOLS_FOLDER],
    testFile: (filePath) => EXISTING_FILES.has(filePath)
};

/**
 * Builds a valid recording request, with the given fields replaced.
 *
 * @param fields - The fields to replace.
 * @returns The request.
 */
const newRequest = (fields: Partial<HarnessRunRequest> = {}): HarnessRunRequest => ({
    harness: { arguments: [], effort: '', environment: {}, executable: '', model: '', type: 'claude' },
    prompt: 'Record a login.',
    recorders: ['desk (UiaDriver)'],
    recording: { authentication: { token: 'g4-token' } },
    timeoutMinutes: 0,
    ...fields
});

describe('G4HarnessRunContract request check', () => {
    it('accepts a valid recording request and a session that records nothing', () => {
        assert.equal(G4HarnessRunContract.getRequestIssue(newRequest(), CHECK_OPTIONS), '');
        assert.equal(G4HarnessRunContract.getRequestIssue(newRequest({ recorders: [], recording: undefined }), CHECK_OPTIONS), '');
    });

    it('refuses with the Hub\'s words, in the Hub\'s order', () => {
        const unknownType = newRequest({ harness: { ...newRequest().harness, type: 'gemini' as any } });
        const cases: [HarnessRunRequest, string][] = [
            [unknownType, 'A harness run needs a harness type: claude, codex, hermes, opencode.'],
            [newRequest({ prompt: '   ' }), 'A harness run needs a prompt.'],
            [newRequest({ recorders: ['desk (UiaDriver)', 'DESK (UIADRIVER)'] }), 'Recorder \'DESK (UIADRIVER)\' is named more than once.'],
            [newRequest({ recorders: ['browser', 'laptop'] }), 'Recorder \'laptop\' is not registered.'],
            [newRequest({ recording: undefined }), 'A recording run needs recording settings with the G4 authentication.']
        ];

        for (const [request, expected] of cases) {
            assert.equal(G4HarnessRunContract.getRequestIssue(request, CHECK_OPTIONS), expected);
        }

        // An unknown type is reported before an empty prompt, as on the Hub.
        assert.equal(
            G4HarnessRunContract.getRequestIssue({ ...unknownType, prompt: '' }, CHECK_OPTIONS),
            'A harness run needs a harness type: claude, codex, hermes, opencode.');
    });

    it('skips blank recorder names, as the Hub does', () => {
        const request = newRequest({ recorders: ['  ', 'browser'] });

        assert.equal(G4HarnessRunContract.getRequestIssue(request, CHECK_OPTIONS), '');
    });

    it('refuses an executable it cannot find, by path or on the PATH', () => {
        const missingPath = path.resolve('partitions', 'start-codex.cmd');
        const missingPathRequest = newRequest({ harness: { ...newRequest().harness, executable: missingPath } });
        const missingCommandRequest = newRequest({ harness: { ...newRequest().harness, type: 'codex' } });

        assert.equal(
            G4HarnessRunContract.getRequestIssue(missingPathRequest, CHECK_OPTIONS),
            `The harness executable '${missingPath}' was not found on this machine.`);
        assert.equal(
            G4HarnessRunContract.getRequestIssue(missingCommandRequest, CHECK_OPTIONS),
            'The harness executable \'codex\' was not found on the PATH of this machine; set the executable path in the harness settings.');
    });
});

describe('G4HarnessRunContract executable search', () => {
    it('finds a launcher by its path, and the type\'s command with an extension on the PATH', () => {
        const launcherPath = path.resolve('partitions', 'start-claude.cmd');
        const harness = newRequest().harness;

        assert.equal(G4HarnessRunContract.getExecutablePath({ ...harness, executable: launcherPath }, CHECK_OPTIONS), launcherPath);
        assert.equal(G4HarnessRunContract.getExecutablePath(harness, CHECK_OPTIONS), path.join(TOOLS_FOLDER, 'claude.cmd'));
        assert.equal(G4HarnessRunContract.getExecutablePath({ ...harness, executable: ' claude.cmd ' }, CHECK_OPTIONS), path.join(TOOLS_FOLDER, 'claude.cmd'));
    });

    it('tries a bare name as written only when it has an extension or no extensions are given', () => {
        const bareFile = path.join(TOOLS_FOLDER, 'claude');
        const options = { ...CHECK_OPTIONS, testFile: (filePath: string) => filePath === bareFile };
        const harness = newRequest().harness;

        assert.equal(G4HarnessRunContract.getExecutablePath(harness, options), '');
        assert.equal(G4HarnessRunContract.getExecutablePath(harness, { ...options, searchExtensions: [] }), bareFile);
    });
});

describe('G4HarnessRunContract result', () => {
    it('reads a result, narrowing every field and keeping the scenario fields of each flow', () => {
        const result = G4HarnessRunContract.convertFromResult({
            durationMilliseconds: 8389,
            errors: ['one', 7, ''],
            exitCode: 0,
            finalMessage: 'Done.',
            flows: [
                { flow: { stages: [] }, name: 'Login', note: 'ok', recorder: 'desk', recordingId: 'rec-1', result: 'passed' },
                { flow: null, recordingId: 'rec-2' },
                { name: 'No id' }
            ],
            harness: 'claude',
            runId: 'run-1',
            status: 'completed'
        });

        assert.deepEqual(result, {
            durationMilliseconds: 8389,
            errors: ['one'],
            exitCode: 0,
            finalMessage: 'Done.',
            flows: [
                { flow: { stages: [] }, name: 'Login', note: 'ok', recorder: 'desk', recordingId: 'rec-1', result: 'passed' },
                { flow: null, name: '', note: '', recorder: '', recordingId: 'rec-2', result: '' }
            ],
            harness: 'claude',
            runId: 'run-1',
            status: 'completed'
        });
    });

    it('reads an unknown status as failed, keeps a null exit code, and refuses what is not an object', () => {
        const unknown = G4HarnessRunContract.convertFromResult({ status: 'exploded' });
        const stopped = G4HarnessRunContract.convertFromResult({ exitCode: null, status: 'stopped' });

        assert.equal(unknown?.status, 'failed');
        assert.equal(stopped?.status, 'stopped');
        assert.equal(stopped?.exitCode, null);
        assert.equal(G4HarnessRunContract.convertFromResult('not a result'), undefined);
        assert.equal(G4HarnessRunContract.convertFromResult([]), undefined);
    });
});
