/*
 * Unit tests for the recorder overlay options: the manifest fields of a UIA recorder entry become the `options`
 * object of the Hub start request, only the fields the manifest sets travel, and the manual start and the
 * autonomous recording request share one conversion.
 */
import * as assert from 'node:assert/strict';

import { Utilities } from '../../extensions/utilities';

import { G4RecordingService } from '../../services/g4-recording-service';

import type { RecorderOptions } from '../../services/g4-recording-service';

/**
 * Builds a UIA recorder as the manifest resolver returns it, with the given overlay options.
 *
 * @param overlayOptions - The overlay options, or undefined when the manifest names none.
 * @returns The recorder.
 */
const newRecorder = (overlayOptions: RecorderOptions['overlayOptions']): RecorderOptions => ({
    baseUrl: 'http://localhost:9955',
    driverParameters: { driver: 'UiaDriver' },
    enabled: true,
    excludeDomContext: true,
    excludeEvents: [{ name: 'Assert' }],
    mode: 'user32',
    overlayOptions,
    postScript: { addToAutomationFlow: false, enabled: false, script: '', shell: 'powershell' },
    preScript: { addToAutomationFlow: false, enabled: true, script: 'echo start', shell: 'powershell' },
    thinkTimeSettings: { enabled: false, maxThinkTime: 0, minThinkTime: 0 },
    useOffset: false
});

describe('Utilities.resolveOverlayOptions', () => {
    it('copies the target, the frame switch, and both assertion settings of a complete entry', () => {
        // A new-project UIA entry carries every overlay field.
        const options = Utilities.resolveOverlayOptions({
            assertions: { enabled: false, waitMilliseconds: 900 },
            frame: { enabled: true },
            target: ' Focused '
        });

        assert.deepEqual(options, {
            assertions: { enabled: false, waitMilliseconds: 900 },
            frame: { enabled: true },
            target: 'Focused'
        });
    });

    it('returns nothing for an entry without overlay fields, so older manifests send the same body', () => {
        // A manifest written before the overlay existed names none of the fields.
        const options = Utilities.resolveOverlayOptions({ mode: 'standard', useOffset: false });

        assert.equal(options, undefined);
    });

    it('leaves out mistyped and empty fields and rounds the wait to whole milliseconds', () => {
        // Hand-edited values: a quoted switch, an empty target, and a fractional wait.
        const options = Utilities.resolveOverlayOptions({
            assertions: { enabled: 'yes', waitMilliseconds: 1250.6 },
            frame: { enabled: 'true' },
            target: '   '
        });

        assert.deepEqual(options, { assertions: { waitMilliseconds: 1251 } });
    });

    it('ignores a wait that is not a finite number', () => {
        // Neither infinity nor text is a usable wait, so the recorder file decides.
        const options = Utilities.resolveOverlayOptions({ assertions: { waitMilliseconds: Number.POSITIVE_INFINITY } });

        assert.equal(options, undefined);
    });
});

describe('G4RecordingService.convertToRecorderSettings', () => {
    it('sends the overlay options as the recorder options and keeps scripts and exclusions local', () => {
        // A recorder whose manifest overrides the target and turns the frame off.
        const settings = G4RecordingService.convertToRecorderSettings(newRecorder({
            frame: { enabled: false },
            target: 'Both'
        }));
        const body = JSON.parse(JSON.stringify(settings));

        assert.deepEqual(body.options, { frame: { enabled: false }, target: 'Both' });
        assert.equal(body.enabled, true);
        assert.equal(body.mode, 'user32');
        assert.equal(body.preScript, undefined);
        assert.equal(body.excludeEvents, undefined);
    });

    it('leaves the options out of the JSON body when the manifest names none', () => {
        // The serialized body is what the Hub and the autonomous helper receive.
        const body = JSON.stringify(G4RecordingService.convertToRecorderSettings(newRecorder(undefined)));

        assert.equal(body.includes('"options"'), false);
        assert.equal(body.includes('"baseUrl":"http://localhost:9955"'), true);
    });
});
