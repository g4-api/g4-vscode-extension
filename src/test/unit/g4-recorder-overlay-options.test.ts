/*
 * Unit tests for the recorder overlay options: the manifest fields of a UIA or Chromium recorder entry become the
 * `options` object of the Hub start request, only the fields the manifest sets travel, and the manual start and
 * the autonomous recording request share one conversion.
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
    it('copies the target, the frame switch, and the assertion and wait settings of a complete entry', () => {
        // A new-project UIA entry carries every overlay field.
        const options = Utilities.resolveOverlayOptions({
            assertions: { enabled: false, waitMilliseconds: 900 },
            frame: { enabled: true },
            target: ' Focused ',
            waits: { enabled: true, timeoutMilliseconds: 10000 }
        });

        assert.deepEqual(options, {
            assertions: { enabled: false, waitMilliseconds: 900 },
            frame: { enabled: true },
            target: 'Focused',
            waits: { enabled: true, timeoutMilliseconds: 10000 }
        });
    });

    it('keeps a wait timeout of any length and rounds it to whole milliseconds', () => {
        // A 15 minute wait has no upper limit; a fractional value is rounded as the recorder expects.
        const longWait = Utilities.resolveOverlayOptions({ waits: { timeoutMilliseconds: 900000 } });
        const fractionalWait = Utilities.resolveOverlayOptions({ waits: { timeoutMilliseconds: 2500.4 } });

        assert.deepEqual(longWait, { waits: { timeoutMilliseconds: 900000 } });
        assert.deepEqual(fractionalWait, { waits: { timeoutMilliseconds: 2500 } });
    });

    it('sends a zero wait timeout unchanged, so the recorder reports the rejection', () => {
        // The recorder owns validation; the extension never drops a typed number it cannot use.
        const options = Utilities.resolveOverlayOptions({ waits: { timeoutMilliseconds: 0 } });

        assert.deepEqual(options, { waits: { timeoutMilliseconds: 0 } });
    });

    it('leaves out a mistyped wait switch and a timeout that is not a finite number', () => {
        // Hand-edited values: a quoted switch and text where a number belongs.
        const options = Utilities.resolveOverlayOptions({ waits: { enabled: 'no', timeoutMilliseconds: '10000' } });

        assert.equal(options, undefined);
    });

    it('copies the overlay fields of a Chromium entry the same way, because the options have one shape', () => {
        // A new-project Chromium entry carries the same overlay fields as a UIA entry.
        const options = Utilities.resolveOverlayOptions({
            driverParameters: { driver: 'ChromeDriver' },
            target: 'Hover',
            frame: { enabled: true },
            assertions: { enabled: true, waitMilliseconds: 1500 },
            waits: { enabled: false, timeoutMilliseconds: 10000 }
        });

        assert.deepEqual(options, {
            target: 'Hover',
            frame: { enabled: true },
            assertions: { enabled: true, waitMilliseconds: 1500 },
            waits: { enabled: false, timeoutMilliseconds: 10000 }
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
        // A recorder whose manifest overrides the target, turns the frame off and lengthens the wait timeout.
        const settings = G4RecordingService.convertToRecorderSettings(newRecorder({
            frame: { enabled: false },
            target: 'Both',
            waits: { timeoutMilliseconds: 600000 }
        }));
        const body = JSON.parse(JSON.stringify(settings));
        const expectedOptions = { frame: { enabled: false }, target: 'Both', waits: { timeoutMilliseconds: 600000 } };

        assert.deepEqual(body.options, expectedOptions);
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
