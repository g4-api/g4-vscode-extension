/*
 * Unit tests for the SAP start values: the manifest fields of a SAP recorder entry become the `options` object of
 * the Hub start request, only the fields the manifest sets travel, and no other recorder sends them.
 */
import * as assert from 'node:assert/strict';

import { Utilities } from '../../extensions/utilities';

import { G4RecordingService } from '../../services/g4-recording-service';

import type { RecorderOptions } from '../../services/g4-recording-service';

/**
 * Builds a SAP recorder as the manifest resolver returns it, with the given start values.
 *
 * @param sapStartOptions - The start values, or undefined when the manifest names none.
 * @returns The recorder.
 */
const newRecorder = (sapStartOptions: RecorderOptions['sapStartOptions']): RecorderOptions => ({
    baseUrl: 'http://localhost:9957',
    driverParameters: { driver: 'SapDriver' },
    enabled: true,
    excludeDomContext: true,
    excludeEvents: [],
    mode: 'standard',
    postScript: { addToAutomationFlow: false, enabled: false, script: '', shell: 'powershell' },
    preScript: { addToAutomationFlow: false, enabled: false, script: '', shell: 'powershell' },
    sapStartOptions,
    thinkTimeSettings: { enabled: false, maxThinkTime: 0, minThinkTime: 0 },
    useOffset: false
});

describe('Utilities.resolveSapStartOptions', () => {
    it('copies the SAP Logon values, the scope and the record-mode switch of a complete entry', () => {
        // A SAP entry that names every start value, with padded text.
        const options = Utilities.resolveSapStartOptions({
            driverParameters: { driver: 'SapDriver' },
            sapLogon: { arguments: ['-new'], connection: ' ERP ', path: 'C:\\SAP\\saplogon.exe' },
            scope: { client: '100', sessions: ['/app/con[0]/ses[0]'], systemName: 'PRD' },
            setRecordMode: false
        });

        assert.deepEqual(options, {
            sapLogon: { arguments: ['-new'], connection: 'ERP', path: 'C:\\SAP\\saplogon.exe' },
            scope: { client: '100', sessions: ['/app/con[0]/ses[0]'], systemName: 'PRD' },
            setRecordMode: false
        });
    });

    it('leaves out blank text, mistyped values and empty lists', () => {
        // Hand-edited values: blank text, a number where text belongs, a quoted switch and a list without text.
        const options = Utilities.resolveSapStartOptions({
            driverParameters: { driver: 'sapdriver' },
            sapLogon: { arguments: [1, ' '], connection: '  ', path: 7 },
            scope: { client: '100', sessions: [] },
            setRecordMode: 'true'
        });

        assert.deepEqual(options, { scope: { client: '100' } });
    });

    it('returns nothing for a SAP entry without start values, so the recorder resolves them itself', () => {
        // The SAP entry of a new project names no start value.
        const options = Utilities.resolveSapStartOptions({ driverParameters: { driver: 'SapDriver' }, port: '9957' });

        assert.equal(options, undefined);
    });

    it('returns nothing for a recorder that is not a SAP recorder, whatever the entry carries', () => {
        // A UIA entry with SAP fields: the UIA recorder would read them as overlay options.
        const options = Utilities.resolveSapStartOptions({
            driverParameters: { driver: 'UiaDriver' },
            scope: { client: '100' }
        });

        assert.equal(options, undefined);
    });
});

describe('G4RecordingService.convertToRecorderSettings for a SAP recorder', () => {
    it('sends the SAP start values as the options of the recorder entry', () => {
        // The start values travel in the field the Hub hands to the recorder.
        const settings = G4RecordingService.convertToRecorderSettings(newRecorder({ scope: { client: '100' } }));

        assert.deepEqual(settings.options, { scope: { client: '100' } });
        assert.equal(settings.mode, 'standard');
        assert.equal(settings.driverParameters.driver, 'SapDriver');
    });

    it('sends no options when the manifest names no start value', () => {
        // Older manifests and new projects keep the same request body.
        const settings = G4RecordingService.convertToRecorderSettings(newRecorder(undefined));

        assert.equal(settings.options, undefined);
    });
});
