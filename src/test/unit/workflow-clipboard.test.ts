/*
 * Unit tests for the canvas clipboard in VS Code: the copy and paste designer plugin reaches the system
 * clipboard through the page, which asks the extension, because a webview cannot read it itself.
 *
 * The real page script (the designer body shim) runs in a sandbox with stand-ins for the page, the
 * designer, the VS Code webview API, and the Hub's G4DesignerPlugins host.
 */
import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';

import { ShowWorkflowCommand } from '../../commands/show-workflow';

// Clipboard text as the copy and paste plugin writes it; the bridge carries any text unchanged.
const STEP_TEXT = '{"g4ClipboardType":"sqd-steps","steps":[]}';

/**
 * Runs the extension's side of one clipboard request against a stand-in clipboard.
 *
 * @param message   - The page's request.
 * @param clipboard - The stand-in for the system clipboard.
 * @returns The messages the extension sent back to the page.
 */
const invokeClipboardRequest = async (message: PageMessage, clipboard: FakeClipboard): Promise<PageMessage[]> => {
    const answers: PageMessage[] = [];
    const panel = {
        webview: {
            postMessage: async (answer: PageMessage): Promise<boolean> => {
                answers.push(answer);

                return true;
            }
        }
    };
    const sendClipboardAnswer = (ShowWorkflowCommand as unknown as {
        sendClipboardAnswer: (panel: unknown, clipboard: FakeClipboard, message: PageMessage) => Promise<void>;
    }).sendClipboardAnswer;

    await sendClipboardAnswer(panel, clipboard, message);

    return answers;
};

/**
 * Runs the designer body shim against stand-ins and returns the pieces a test drives.
 *
 * @returns The clipboard the page registered, the messages it posted, and a function that sends a
 *     message to the page.
 */
const startShim = (): ShimHarness => {
    // Collect the page listeners, so the test can raise extension messages.
    const messageListeners: ((event: unknown) => void)[] = [];
    const postedMessages: PageMessage[] = [];
    const harness: Partial<ShimHarness> = {
        postedMessages,
        sendToPage: (data: PageMessage): void => messageListeners.forEach(listener => listener({ data }))
    };

    // Stand in for the Hub page; the designer itself is not needed, since no bot is opened.
    const sandbox: Record<string, unknown> = {
        console,
        document: { getElementById: () => ({ addEventListener: (): void => undefined }) },
        G4DesignerPlugins: {
            setClipboard: (clipboard: FakeClipboard): void => {
                harness.clipboard = clipboard;
            },
            setStateStorage: (): void => undefined
        },
        window: {
            addEventListener: (type: string, listener: (event: unknown) => void): void => {
                if (type === 'message') {
                    messageListeners.push(listener);
                }
            },
            vscodeApi: { postMessage: (message: PageMessage): number => postedMessages.push(message) }
        }
    };

    sandbox.globalThis = sandbox;

    // Run the page script exactly as the designer tab receives it.
    const shimHtml = (ShowWorkflowCommand as unknown as { getBodyShim: () => string; }).getBodyShim();

    vm.runInNewContext(shimHtml.replace('<script>', '').replace('</script>', ''), sandbox);

    return harness as ShimHarness;
};

describe('Canvas clipboard in VS Code', () => {
    it('answers a read with the clipboard text, under the request id', async () => {
        const answers = await invokeClipboardRequest(
            { payload: { requestId: 7 }, type: 'workflow:clipboard:read' },
            { readText: async () => STEP_TEXT, writeText: async () => undefined });

        assert.deepEqual(answers, [{ payload: { requestId: 7, text: STEP_TEXT }, type: 'workflow:clipboard' }]);
    });

    it('writes the copied step, and answers without the clipboard text', async () => {
        const writtenTexts: string[] = [];
        const answers = await invokeClipboardRequest(
            { payload: { requestId: 8, text: STEP_TEXT }, type: 'workflow:clipboard:write' },
            {
                readText: async () => 'not asked for',
                writeText: async (text) => {
                    writtenTexts.push(text);
                }
            });

        assert.deepEqual(writtenTexts, [STEP_TEXT]);
        assert.deepEqual(answers, [{ payload: { requestId: 8, text: undefined }, type: 'workflow:clipboard' }]);
    });

    it('answers a failed read with the reason, so the page does not wait forever', async () => {
        const answers = await invokeClipboardRequest(
            { payload: { requestId: 9 }, type: 'workflow:clipboard:read' },
            {
                readText: async () => {
                    throw new Error('Clipboard is locked.');
                },
                writeText: async () => undefined
            });

        assert.deepEqual(answers, [{ payload: { error: 'Clipboard is locked.', requestId: 9 }, type: 'workflow:clipboard' }]);
    });

    it('routes the plugin clipboard through the extension and matches each answer to its request', async () => {
        const { clipboard, postedMessages, sendToPage } = startShim();

        // Start two requests, then answer them in the other order.
        const readText = clipboard.readText();
        const writeText = clipboard.writeText(STEP_TEXT);
        const [readRequest, writeRequest] = postedMessages.filter(i => i.type.startsWith('workflow:clipboard:'));

        assert.equal(readRequest.type, 'workflow:clipboard:read');
        assert.equal(writeRequest.type, 'workflow:clipboard:write');
        assert.equal(writeRequest.payload?.text, STEP_TEXT);

        sendToPage({ payload: { requestId: writeRequest.payload?.requestId }, type: 'workflow:clipboard' });
        sendToPage({ payload: { requestId: readRequest.payload?.requestId, text: 'answer' }, type: 'workflow:clipboard' });

        await writeText;
        assert.equal(await readText, 'answer');
    });

    it('rejects a request the extension could not serve', async () => {
        const { clipboard, postedMessages, sendToPage } = startShim();
        const readText = clipboard.readText();
        const request = postedMessages.find(i => i.type === 'workflow:clipboard:read');

        sendToPage({
            payload: { error: 'Clipboard is locked.', requestId: request?.payload?.requestId },
            type: 'workflow:clipboard'
        });

        // The error comes from the sandbox, so it is matched by its message, not by its class.
        await assert.rejects(readText, { message: 'Clipboard is locked.' });
    });
});

// Compile-time contracts stay after the executable code; interfaces precede type aliases, and a caller
// precedes its local dependency chain before A-Z order resumes.

/**
 * What a test drives and observes on the running body shim.
 */
interface ShimHarness {
    /** The clipboard the page registered with the designer plugins host. */
    clipboard: FakeClipboard;

    /** The messages the page posted to the extension. */
    postedMessages: PageMessage[];

    /** Sends a message from the extension to the page. */
    sendToPage: (data: PageMessage) => void;
}

/**
 * The two clipboard members the bridge uses, on VS Code's side and on the plugin host's side.
 */
interface FakeClipboard {
    /** Returns the clipboard's text. */
    readText: () => Promise<string>;

    /** Puts text on the clipboard. */
    writeText: (text: string) => Promise<void>;
}

/**
 * A clipboard message between the page and the extension.
 *
 * @remarks
 * Models only the members the clipboard messages carry; messages of other features leave them out.
 */
interface PageMessage {
    /** The message payload; optional, because not every page message has one. */
    payload?: {
        /** Why the clipboard could not be reached; only on a failed answer. */
        error?: string;

        /** Number that matches an answer to its request. */
        requestId?: unknown;

        /** The clipboard's text; only on a write request and a read answer. */
        text?: string;
    };

    /** The message type, for example workflow:clipboard:read. */
    type: string;
}
