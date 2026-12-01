import * as fs from 'node:fs';
import os = require('os');
import path = require('path');
import * as vscode from 'vscode';

import { randomInt } from 'node:crypto';

import { Global } from '../constants/global';

import { LogSettings } from '../logging/logger-base';

import type {
    RecorderOverlayAssertionOptions,
    RecorderOverlayOptions,
    RecorderOverlayWaitOptions,
    RecorderSapLogonOptions,
    RecorderSapScopeOptions,
    RecorderSapStartOptions
} from '../clients/g4-recordings-client';

import type { RecorderOptions } from '../services/g4-recording-service';
import { G4BrandingService } from '../services/g4-branding-service';
import { G4RecordedEventsFilter } from '../services/g4-recorded-events-filter';

// A connection failure in HttpClient's error text: refused, unknown host, unreachable, reset, or
// timed out. Linear: an alternation of literals with no quantifier.
const HUB_UNREACHABLE_PATTERN = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|ETIMEDOUT|timed out/i;

// What to check when the Hub could not be reached.
const HUB_UNREACHABLE_GUIDANCE = 'Check that the Hub is running and the g4Server settings in manifest.json.';

export class Utilities {
    /**
     * Cached global project-manifest snapshot shared by every consumer.
     *
     * @remarks
     * Module-level mutable state is required here so the whole extension reads one manifest
     * object instead of many local copies. It is loaded on first getManifest() access and
     * replaced only by updateManifest() when settings are applied, so a manual edit to
     * manifest.json does not take effect until an explicit apply.
     */
    private static _manifest: any;

    /**
     * Checks whether a given string is valid JSON.
     *
     * @param str - The string to validate as JSON.
     * 
     * @returns `true` if `str` can be parsed as JSON; otherwise `false`.
     */
    public static assertJson(str: string): boolean {
        try {
            // Attempt to parse the string as JSON
            JSON.parse(str);
            // If parsing succeeds without throwing, the string is valid JSON
            return true;
        } catch {
            // If parsing throws an error, the string is not valid JSON
            return false;
        }
    }

    /**
     * Alias for `assertUndefinedOrNull` to check if a value is `null` or `undefined`.
     *
     * @param obj - The value to test.
     * 
     * @returns `true` if `obj` is `null`, `undefined`, or if an error occurs during the check; otherwise `false`.
     */
    public static assertNullOrUndefined(obj: any): boolean {
        // Delegate to the internal check that safely handles getters and unexpected errors
        return this.assertUndefinedOrNull(obj);
    }

    /**
     * Selects a G4 sandbox folder through the VS Code folder picker.
     *
     * @remarks
     * Uses explicit VS Code UI state because sandbox selection requires user interaction owned by
     * the extension host. Cancellation is treated as a non-error result so callers can preserve
     * their current sandbox value.
     *
     * @returns The selected sandbox folder path, or undefined when the dialog is cancelled.
     */
    public static async selectSandboxLocation(): Promise<string | undefined> {
        // Open a single-folder picker so the user can choose the sandbox root.
        const selection = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: G4BrandingService.getText('Select {product} Sandbox')
        });

        // Treat cancellation as an empty result rather than an error.
        const isSandboxSelectionEmpty = !selection || selection.length === 0;

        if (isSandboxSelectionEmpty) {
            return undefined;
        }

        // Use fsPath so callers receive a native path on every platform.
        return selection[0].fsPath;
    }

    /**
     * Converts a Base64-encoded string into a UTF-8 string.
     *
     * This method safely handles non-Latin characters by:
     * - Decoding the Base64 value into a binary string.
     * - Converting each binary character into a byte.
     * - Decoding the byte array as UTF-8 text.
     *
     * @param base64 - The Base64-encoded string to decode.
     * @returns The decoded UTF-8 string.
     */
    public static convertFromBase64(base64: string): string {
        // Decode the Base64 string into a binary string.
        // Each character in this string represents one byte.
        const binary = atob(base64);

        // Convert the binary string into a byte array.
        const bytes = Uint8Array.from(binary, char =>
            // Use codePointAt(0) to satisfy linting rules that prefer
            // Unicode-aware character access over charCodeAt(0).
            char.codePointAt(0)!
        );

        // Decode the byte array as UTF-8 so non-Latin characters are restored correctly.
        return new TextDecoder('utf-8').decode(bytes);
    }

    /**
     * Converts a Hub failure that is not a JSON problem body into one readable sentence.
     *
     * @remarks
     * Compute-only. HttpClient resolves network failures with the error's stack trace, so only the
     * first line is kept. A connection failure (refused, unknown host, unreachable, reset, or timed
     * out) means the Hub never answered, so it is reported as unreachable rather than as a rejection.
     *
     * @param failure - Failure text returned by a G4Client publish call.
     * @param subject - What was published, for the message ('flow' or 'template').
     * @returns The sentence for the publish banner.
     */
    public static convertToHubFailureText(failure: string, subject: string): string {
        // Keep the first line: the rest of a network failure is a stack trace the user cannot act on.
        const lineBreakIndex = failure.indexOf('\n');
        const firstLineText = lineBreakIndex === -1
            ? failure
            : failure.slice(0, lineBreakIndex);
        const firstLine = firstLineText.trim();

        // A connection failure names its cause, so the user knows to check the Hub, not the form.
        const unreachableMatch = HUB_UNREACHABLE_PATTERN.exec(firstLine);

        if (unreachableMatch) {
            return G4BrandingService.getText(`Could not reach the {hub} (${unreachableMatch[0]}). ${HUB_UNREACHABLE_GUIDANCE}`);
        }

        return `The Hub rejected the ${subject}: ${firstLine}`;
    }

    /**
     * Deserialize the raw file bytes into VS Code notebook cells.
     * 
     * @param content The raw text of file content.
     * 
     * @returns A NotebookData object containing two cells: markdown and JSON.
     */
    public static deserializeNotebook(content: string, splitToken: string): vscode.NotebookData {
        try {
            // Find the index of the split token to separate sections
            const i = content.indexOf(splitToken);

            // If token found, split into markdown and JSON parts, else treat entire text as markdown
            const mdPart = i >= 0
                ? content.substring(0, i)
                : content;

            const jsPart = i >= 0
                ? content.substring(i + splitToken.length)
                : '';

            // Create notebook cells: first markdown, then JSON code
            const cells: vscode.NotebookCellData[] = [
                {
                    kind: vscode.NotebookCellKind.Markup,
                    languageId: 'markdown',
                    value: mdPart
                },
                {
                    kind: vscode.NotebookCellKind.Code,
                    languageId: 'json',
                    value: jsPart
                }
            ];

            // Return the NotebookData object with the cells
            // Note: Cells are always returned in the order they were added
            //       so the first cell is markdown and the second is JSON.
            return new vscode.NotebookData(cells);
            // On error, return an empty notebook to prevent VS Code error popups
        } catch (e) {
            console.error(e);
            return {
                cells: []
            };
        }
    }

    /**
     * Finds the newest installed G4 sandbox folder for the current OS, or undefined when none exists.
     *
     * @remarks
     * Compute-only. Windows searches C:\g4-sandbox-* and C:\g4-sandbox\g4-sandbox-*; other
     * platforms search the same layout under /opt. Missing roots are ignored. "Newest" is the
     * highest folder name using a numeric-aware compare.
     *
     * @returns The full path of the newest sandbox folder, or undefined.
     */
    public static findLatestSandbox(): string | undefined {
        // Resolve the platform root that hosts the sandbox folders.
        const isWindows = os.platform() === 'win32';
        const windowsRoot = path.win32.parse('C:/').root;
        const root = isWindows ? windowsRoot : '/opt';

        // The two candidate layouts: directly under the root, and nested under a g4-sandbox folder.
        const searchDirectories = [
            root,
            path.join(root, 'g4-sandbox')
        ];

        // Collect every versioned sandbox folder found across the candidate layouts.
        const candidates: string[] = [];

        for (const directory of searchDirectories) {
            let entries: fs.Dirent[] = [];

            try {
                entries = fs.readdirSync(directory, { withFileTypes: true });
            } catch {
                // Directory missing or unreadable; skip it.
                continue;
            }

            for (const entry of entries) {
                // Match versioned sandbox folders only (g4-sandbox-<something>).
                if (entry.isDirectory() && /^g4-sandbox-.+/i.test(entry.name)) {
                    candidates.push(path.join(directory, entry.name));
                }
            }
        }

        // Nothing found on this machine.
        if (candidates.length === 0) {
            return undefined;
        }

        // Pick the newest by folder name (numeric-aware), so the highest version wins.
        candidates.sort((a, b) =>
            path.basename(b).localeCompare(path.basename(a), undefined, { numeric: true, sensitivity: 'base' })
        );

        return candidates[0];
    }

    /**
     * Recursively retrieves all file paths under the specified directory.
     *
     * @param directory - The root directory path to start searching from.
     * 
     * @returns An array of absolute file paths for all files found within the directory tree.
     */
    public static getFiles(directory: string): string[] {
        // Initialize an array to collect file paths
        const list: string[] = [];

        /**
         * Helper function to traverse directories recursively.
         *
         * @param directoryPath - Current directory path in the recursion.
         */
        const getFilesFromDirectory = (directoryPath: string): void => {
            // Read all entries (files and subdirectories) in the current directory
            const entries = fs.readdirSync(directoryPath);

            for (const entry of entries) {
                // Build the full path for the current entry
                const filePath = path.join(directoryPath, entry);
                // Get filesystem stats to determine if entry is a file or directory
                const stats = fs.statSync(filePath);

                if (stats.isDirectory()) {
                    // If it's a directory, recurse into it
                    getFilesFromDirectory(filePath);
                } else {
                    // If it's a file, add its absolute path to the results list
                    list.push(filePath);
                }
            }
        };

        // Begin recursion from the provided root directory
        getFilesFromDirectory(directory);

        // Return the accumulated list of file paths
        return list;
    }

    /**
     * Recursively searches a directory for JSON files whose base names match any in a given list.
     *
     * @param directory    - The root directory path to begin the search.
     * @param arrayOfNames - An array of file base names (without the `.json` extension) to match.
     * 
     * @returns An array of full file paths for all matching JSON files.
     */
    public static getFilesByFileNames(directory: string, arrayOfNames: string[]): string[] {
        // Accumulates matching file paths
        const list: string[] = [];

        // Store the requested base names once so each discovered file has a bounded lookup.
        const targetNames = new Set(arrayOfNames);

        /**
         * Helper function that walks the directory tree recursively.
         */
        const getFilesFromDirectory = (directoryPath: string): void => {
            // Read all entries (files and subdirectories) in the current directory
            const files = fs.readdirSync(directoryPath);

            for (const file of files) {
                const filePath = path.join(directoryPath, file);
                const stats = fs.statSync(filePath);

                if (stats.isDirectory()) {
                    // If it's a directory, recurse into it
                    getFilesFromDirectory(filePath);

                } else {
                    // Use path parsing instead of regex so file-name extraction stays linear.
                    const isJsonFile = path.extname(filePath) === '.json';
                    const fileName = path.basename(filePath, '.json');

                    // Record only JSON files whose base names match the requested names.
                    if (isJsonFile && targetNames.has(fileName)) {
                        list.push(filePath);
                    }
                }
            }
        };

        // Start the recursive search from the provided root directory
        getFilesFromDirectory(directory);

        // Return all matching file paths
        return list;
    }

    /**
     * Retrieves a flat, alphabetically sorted list of folders (A-Z) followed by files (A-Z)
     * from the specified directory, with optional exclusion and inclusion filters.
     *
     * @param folderPath     - Absolute path of the directory to scan.
     * @param excludeFolders - Names of subfolders to skip (case-insensitive). Defaults to [].
     * @param includeFiles   - File extensions (including the dot, e.g. ".TS") to include (case-insensitive).
     *                          If empty, all files are included. Defaults to [].
     * 
     * @returns An array of names (folders first, then files), sorted alphabetically.
     */
    public static getFilesAndFolders(folderPath: string, excludeFolders: string[] = [], includeFiles: string[] = []): string[] {
        // Delegate to the internal resolver which handles reading, filtering, and sorting
        return this.resolveFilesAndFolders(folderPath, excludeFolders, includeFiles);
    }

    /**
     * Retrieves the first match from a RegExpMatchArray.
     *
     * @param regexMatch - The result array from a RegExp match operation, or null if no match was attempted.
     * 
     * @returns The first matching substring, or an empty string if no match is found.
     */
    public static getFirstMatch(regexMatch: RegExpMatchArray | null): string {
        // If the match array exists and has at least one element, return the first match
        if (regexMatch && regexMatch.length > 0) {
            return regexMatch[0];
        }

        // Otherwise, return an empty string to indicate no match
        return "";
    }

    /**
     * Retrieves the logging configuration for the G4 Server from the project manifest.
     *
     * If a clientLogSettings is defined in the manifest, it will be returned.
     * Otherwise, a sensible default configuration is provided.
     *
     * @returns {LogSettings} The resolved or default log settings.
     */
    public static getLogSettings(): LogSettings {
        // Attempt to load the project manifest
        const manifest = this.resolveProjectManifest();

        // Check whether a manifest object was successfully returned
        const hasManifest = !this.assertUndefinedOrNull(manifest);

        // Check whether the manifest contains a clientLogSettings section
        const hasClientConfig = hasManifest && !this.assertUndefinedOrNull(manifest.settings?.clientLogSettings);

        // If clientLogSettings exists on the manifest, use it
        if (hasClientConfig) {
            return manifest.settings.clientLogSettings;
        }

        // Otherwise, return a default log configuration
        return {
            // Default to informational-level logging
            logLevel: "information",
            sourceOptions: {
                // Only include explicitly listed sources (none by default)
                filter: "include",

                // No specific sources to include; all will be excluded
                sources: []
            }
        };
    }

    /**
     * Loads the workspace project manifest, or falls back to the base manifest if none is found.
     *
     * @returns The parsed manifest object from `manifest.json` in the workspace (if present),
     *          otherwise the default base manifest object.
     */
    public static getManifest(): any {
        // Load the global snapshot on first access; later reads return the same cached object so
        // every consumer shares one manifest. updateManifest() replaces it when settings change.
        const isManifestLoaded = this._manifest !== null && this._manifest !== undefined;

        if (!isManifestLoaded) {
            this._manifest = this.resolveProjectManifest();
        }

        return this._manifest;
    }

    /**
     * Re-reads the project manifest from disk and replaces the global snapshot.
     *
     * @remarks
     * Called when settings are applied (settings save / Apply Settings) so every consumer of
     * getManifest() observes the new values without a window reload. Owns the shared snapshot
     * state and returns the refreshed manifest for convenience.
     *
     * @returns The refreshed manifest object.
     */
    public static updateManifest(): any {
        // Re-read the workspace manifest and replace the cached snapshot in place.
        this._manifest = this.resolveProjectManifest();

        return this._manifest;
    }

    /**
     * Retrieves the full text range of the currently active editor document.
     *
     * @returns A `vscode.Range` that spans from the start of the first line
     *          to the end of the last line, or a zero-length range at (0,0)
     *          if no document is open.
     */
    public static getOpenDocumentRange(): vscode.Range {
        // Attempt to get the active document from the current editor
        const document = vscode.window.activeTextEditor?.document;

        // If there's no active document (no editor open), return a zero-length range at the start
        if (!document) {
            const zeroPos = new vscode.Position(0, 0);
            return new vscode.Range(zeroPos, zeroPos);
        }

        // Retrieve the first and last line in the document
        const firstLine = document.lineAt(0);
        const lastLine = document.lineAt(document.lineCount - 1);

        // Construct and return a range from the start of the first line to the end of the last line
        return new vscode.Range(firstLine.range.start, lastLine.range.end);
    }

    /**
     * Retrieves the text content of the currently active editor document.
     *
     * @returns The full document text as a string, or an empty string if no editor is open.
     */
    public static getOpenDocumentText(): string {
        // Get the active text editor in VS Code (if any)
        const editor = vscode.window.activeTextEditor;

        // If there is no active editor (e.g., no file open), return an empty string
        if (!editor) {
            return '';
        }

        // Otherwise, return the document's text content
        return editor.document.getText();
    }

    /**
     * Public wrapper to load a named resource file from the `resources` directory.
     *
     * @param resourceName - The filename of the resource to load (e.g., `"config.json"`).
     * 
     * @returns The file contents as a UTF-8 string, or an empty string if the resource cannot be read.
     */
    public static getResource(resourceName: string): string {
        // Delegate to the private resolver which handles file lookup and error swallowing
        return this.resolveResource(resourceName);
    }

    /**
     * Resolves the absolute filesystem path of a bundled extension resource without
     * reading it, mirroring {@link Utilities.getResource}'s lookup.
     *
     * @remarks
     * Useful for copying an entire resource folder (e.g. the learning-path docs) into
     * a generated project. Returns the namespaced candidate path even when it does not
     * exist, so callers can surface a clear error.
     *
     * @param resourceName - A namespaced resource path (e.g., `"resources.docs/quick-start"`).
     *
     * @returns The absolute path to the resource file or folder.
     */
    public static getResourcePath(resourceName: string): string {
        // Determine the extension root the same way resolveResource does.
        const directoryPath = path.resolve(__dirname, '..');

        // Reuse the shared resolver so path lookup stays consistent with getResource.
        return this.resolveResourcePath(directoryPath, resourceName);
    }

    /**
     * Retrieves the full G4 server endpoint URL from the project manifest.
     *
     * @returns The endpoint URL in the format `<schema>://<host>:<port>`,
     *          or an empty string if no server configuration is found.
     */
    public static getG4Endpoint(): string {
        // Delegate to resolveG4Endpoint which constructs the URL or returns an empty string
        return this.resolveG4Endpoint();
    }

    /**
     * Retrieves the G4 server configuration object from the project manifest.
     *
     * @returns The `ServerConfiguration` defined under the `G4Server` key,
     *          or `undefined` if no configuration is found.
     */
    public static getG4Server(): any {
        // Delegate to resolveG4Server which reads and parses the manifest
        // without falling back to the default base manifest.
        return this.resolveG4Server();
    }

    /**
     * Tests whether a URI points to a supported bot file inside one of the given workspace folders.
     *
     * @remarks
     * Shared by every bot command (Open as JSON, Open in Workflow Editor, Publish as Flow) so the
     * Explorer menu rules and the command-side checks stay the same. A folder matches by path
     * segment relative to a workspace folder, so `bots` accepts `bots/x.json` and
     * `bots/shop/x.json` but not `base.bots/x.json` or `bots.examples/x.json`; callers that also accept
     * base or example bots pass additional folder names (for example 'base.bots' and 'bots.examples').
     *
     * @param uri - Resource to test.
     * @param extensions - Accepted lower-case file extensions, including the dot (for example '.json').
     * @param folderNames - Accepted folder names; defaults to 'bots'.
     * @returns True when the file has an accepted extension and sits under an accepted folder.
     */
    public static testBotFile(uri: vscode.Uri, extensions: string[], folderNames: string[] = ['bots']): boolean {
        // Only local files can be bot files.
        if (uri.scheme !== 'file') {
            return false;
        }

        // The extension must be one of the accepted ones.
        const supportedExtensions = new Set(extensions);

        if (!supportedExtensions.has(path.extname(uri.fsPath).toLowerCase())) {
            return false;
        }

        // Some path segment under a workspace folder must be an accepted folder name.
        // Separators are runs of forward or back slashes; linear, one character class.
        const pathSeparatorPattern = /[\\/]+/;
        const acceptedFolders = new Set(folderNames.map(name => name.toLowerCase()));
        const folders = vscode.workspace.workspaceFolders ?? [];

        return folders.some(folder => {
            const relativePath = path.relative(folder.uri.fsPath, uri.fsPath);
            const isOutsideFolder = !relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath);

            if (isOutsideFolder) {
                return false;
            }

            return relativePath
                .split(pathSeparatorPattern)
                .some(segment => acceptedFolders.has(segment.toLowerCase()));
        });
    }

    /**
     * Tests whether a URI points to a saved report under the reports folder of a workspace folder.
     *
     * @remarks
     * Shared by the Explorer menu list, the Open in Report Viewer command, and the report viewer, so
     * all three accept the same files. Unlike {@link Utilities.testBotFile}, the folder is anchored:
     * `reports` must be the first segment below a workspace folder, so `reports/a.g4rpt` and
     * `reports/sub/b.g4rpt` match but `src/reports/c.g4rpt` does not.
     *
     * @param uri - Resource to test.
     * @returns True when the URI is a local .g4rpt file below `<workspace folder>/reports`.
     */
    public static testReportFile(uri: vscode.Uri): boolean {
        // Only local .g4rpt files can be saved reports.
        if (uri.scheme !== 'file' || path.extname(uri.fsPath).toLowerCase() !== '.g4rpt') {
            return false;
        }

        // The first segment below some workspace folder must be the reports folder.
        // Separators are runs of forward or back slashes; linear, one character class.
        const pathSeparatorPattern = /[\\/]+/;
        const folders = vscode.workspace.workspaceFolders ?? [];

        return folders.some(folder => {
            const relativePath = path.relative(folder.uri.fsPath, uri.fsPath);
            const isOutsideFolder = !relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath);

            if (isOutsideFolder) {
                return false;
            }

            const segments = relativePath.split(pathSeparatorPattern);

            return segments.length > 1 && segments[0].toLowerCase() === 'reports';
        });
    }

    /**
     * Resolves the absolute path to a specified system folder within the current workspace.
     *
     * @param folder - The folder name to resolve. Valid options:
     *                 'configurations', 'environments', 'models',
     *                 'templates', 'resources', or 'tests'.
     * 
     * @returns The fully-qualified path to the requested folder,
     *          with any leading backslash removed for Windows-style URIs.
     */
    public static getSystemFolderPath(folder: 'bots' | 'configurations' | 'environments' | 'models' | 'templates' | 'resources' | 'tests'): string {
        // Attempt to get the first workspace folder's file system path
        let workspace = vscode.workspace.workspaceFolders
            ?.map(f => f.uri.path)[0];

        // Normalize undefined to an empty string to avoid path.join errors
        workspace = workspace ?? '';

        // Construct the target folder path inside the workspace
        const systemFolderPath = path.join(workspace, folder);

        // On Windows, VSCode URI paths may begin with a leading backslash (e.g., "\C:\...")
        // Strip it off to produce a valid file system path
        return systemFolderPath.startsWith('\\')
            ? systemFolderPath.substring(1)
            : systemFolderPath;
    }

    /**
     * Calculates the absolute path to a system utility folder (e.g., build, docs, scripts)
     * located alongside the current workspace folder.
     *
     * @param folder - The name of the utility folder to resolve ('build', 'docs', or 'scripts').
     * 
     * @returns The resolved folder path, with any leading backslash removed for Windows paths.
     */
    public static getSystemUtilityFolderPath(folder: 'build' | 'docs' | 'scripts'): string {
        // Retrieve the first workspace folder's file system path (if any)
        let workspace = vscode.workspace.workspaceFolders
            ?.map(f => f.uri.path)[0];

        // Normalize undefined to empty string to avoid errors in path operations
        workspace = workspace ?? '';

        // Construct the target folder path by navigating up one level from workspace
        // and into the specified utility folder (e.g., "../build")
        const targetPath = path.join(workspace, '..', folder);

        // On Windows, VSCode URIs may start with a leading backslash (e.g., "\C:\...")
        // Remove it to form a valid file system path
        return targetPath.startsWith('\\')
            ? targetPath.substring(1)
            : targetPath;
    }

    /**
     * Generates a timestamp string in the format `DD/MM/YY, HH:MM:SS.mmm`.
     *
     * @returns A formatted timestamp using the 'en-GB' locale with two-digit date/time components
     *          and three-digit milliseconds appended after a dot.
     */
    public static getTimestamp(): string {
        // Create a new Date instance representing the current date and time
        const date = new Date();

        // Define formatting options for day, month, year, hour, minute, and second
        const options: Intl.DateTimeFormatOptions = {
            year: '2-digit',   // two-digit year (e.g., "25")
            month: '2-digit',  // two-digit month (e.g., "07" for July)
            day: '2-digit',    // two-digit day of month (e.g., "21")
            hour: '2-digit',   // two-digit hour (24-hour clock)
            minute: '2-digit', // two-digit minute
            second: '2-digit', // two-digit second
            hour12: false      // use 24-hour clock rather than AM/PM
        };

        // Format date/time according to 'en-GB' locale (produces "DD/MM/YY, HH:MM:SS")
        const base = date.toLocaleString('en-GB', options);

        // Append milliseconds (three digits) for higher precision
        const ms = date.getMilliseconds().toString().padStart(3, '0');

        // Return the complete timestamp in the format "DD/MM/YY, HH:MM:SS.mmm"
        return `${base}.${ms}`;
    }

    /**
     * Generates a random alphanumeric string of the specified length.
     *
     * @param length - The desired length of the generated string.
     * @returns A random string containing uppercase, lowercase, and numeric characters.
     *
     * @example
     * const token = Utils.newRandomString(10);
     * console.log(token); // Example output: "aZ8kL2mP0q"
     */
    public static newRandomString(length: number): string {
        // Define the character set from which random characters will be chosen
        const allowedCharacters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

        // Initialize an empty result string
        let result = '';

        // Loop 'length' times to build the string
        for (let i = 0; i < length; i++) {
            // Pick a crypto-backed random index so generated identifiers stay safe if reused.
            const randomIndex = randomInt(allowedCharacters.length);

            // Append the randomly selected character to the result
            result += allowedCharacters.charAt(randomIndex);
        }

        // Return the completed random string
        return result;
    }

    /**
     * Resolves a readable message from a thrown value without default object stringification.
     *
     * @remarks
     * Compute-only. An `Error` yields its message and a string is used as-is; any other value gets a JSON
     * form, so an object never reaches a log or notification as `[object Object]`.
     *
     * @param error - The value caught from a failed operation (typed `unknown` in a catch clause).
     * @returns The most readable message for the value.
     */
    public static resolveErrorMessage(error: unknown): string {
        if (error instanceof Error) {
            return error.message;
        }

        if (typeof error === 'string') {
            return error;
        }

        // Any other thrown value gets a readable JSON form instead of default object stringification.
        try {
            return JSON.stringify(error) ?? 'Unknown error';
        } catch {
            return 'Unknown error';
        }
    }

    /**
     * Resolves and returns the list of event capture endpoints (recorders) from the project manifest.
     *
     * @remarks
     * This method looks into the project manifest for a `g4EventCapture` property,
     * which is expected to be an array of endpoint configurations.
     * Each configuration should include `schema`, `host`, and `port`.
     *
     * @returns {string[]} An array of endpoint URLs in the format `<schema>://<host>:<port>`.
     * If no valid endpoints are found, an empty array is returned.
     */
    public static resolveEventsCaptureOptions(): RecorderOptions[] {
        // Load the project manifest (contains metadata and configurations for this project)
        const manifest = this.resolveProjectManifest();

        // Extract the recorders array from the manifest (if it exists)
        const recordersEndpoints: any[] = manifest?.settings?.recorderSettings?.recorders;

        // If the property is missing or not an array, return an empty list
        if (!recordersEndpoints || !Array.isArray(recordersEndpoints)) {
            return [];
        }

        // Container for fully resolved endpoint URLs
        const endpoints: RecorderOptions[] = [];

        // Iterate through each item in the recorders array
        for (const item of recordersEndpoints) {
            // Construct a URL string using schema, host, and port
            const url = `${item.schema}://${item.host}:${item.port}`;


            // Add the constructed URL and driver parameters to the endpoints list. The pre/post
            // scripts and the excluded events are normalized here (with safe defaults for older manifests)
            // so the recorder start/stop commands can apply them without re-reading the manifest.
            endpoints.push({
                baseUrl: url,
                driverParameters: item.driverParameters,
                mode: item.mode || 'standard',
                overlayOptions: this.resolveOverlayOptions(item),
                sapStartOptions: this.resolveSapStartOptions(item),
                enabled: item.enabled ?? false,
                excludeDomContext: item.excludeDomContext !== false,
                excludeEvents: G4RecordedEventsFilter.convertToEventExclusions(item.excludeEvents),
                useOffset: item.useOffset ?? false,
                thinkTimeSettings: {
                    enabled: item.thinkTimeSettings?.enabled ?? false,
                    minThinkTime: item.thinkTimeSettings?.minThinkTime ?? 0,
                    maxThinkTime: item.thinkTimeSettings?.maxThinkTime ?? 0
                },
                preScript: {
                    enabled: item.preScript?.enabled ?? false,
                    shell: item.preScript?.shell ?? 'powershell',
                    script: item.preScript?.script ?? '',
                    addToAutomationFlow: item.preScript?.addToAutomationFlow ?? false
                },
                postScript: {
                    enabled: item.postScript?.enabled ?? false,
                    shell: item.postScript?.shell ?? 'powershell',
                    script: item.postScript?.script ?? '',
                    addToAutomationFlow: item.postScript?.addToAutomationFlow ?? false
                }
            });
        }

        // Return the completed list of endpoints
        return endpoints;
    }

    /**
     * Resolves the expected `manifest.json` file path for the current workspace.
     *
     * Behavior:
     * - Uses the first opened workspace folder.
     * - If the workspace folder itself is `src`, the manifest is expected directly under it.
     * - Otherwise, the manifest is expected under `<workspace>/src/manifest.json`.
     *
     * @returns The resolved file-system path to `manifest.json`.
     */
    public static resolveManifestUri(): string {
        // Get the first workspace folder, if one is currently opened in VS Code.
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

        // Resolve the workspace file-system path.
        // `fsPath` is preferred over `uri.path` because it handles Windows paths correctly.
        let workspace = workspaceFolder?.uri.fsPath ?? '';

        // Resolve the expected manifest location.
        // If the workspace already points to the `src` folder, place the manifest there.
        // Otherwise, assume the standard project structure: <workspace>/src/manifest.json.
        const manifest = workspace.endsWith('src')
            ? path.join(workspace, 'manifest.json')
            : path.join(workspace, 'src', 'manifest.json');

        // Return the normalized manifest file path.
        return manifest;
    }

    /**
     * Resolves the recorder overlay options of one manifest recorder entry: `target`, `frame.enabled`,
     * `assertions.enabled`, `assertions.waitMilliseconds`, `waits.enabled` and `waits.timeoutMilliseconds`.
     *
     * @remarks
     * Compute-only: reads the entry and returns a new object. Only the fields the manifest sets with the expected type
     * are copied, so a missing or mistyped field is never sent and the recorder's own `assertions.json` decides it.
     * The recorder validates the values, including a wait timeout of zero or less; the extension only shapes them.
     *
     * @param item - One entry of `settings.recorderSettings.recorders`.
     * @returns The options to send, or `undefined` when the entry names none of them.
     */
    public static resolveOverlayOptions(item: any): RecorderOverlayOptions | undefined {
        // Copy the target and the frame switch when the manifest sets them.
        const overlayOptions: RecorderOverlayOptions = {};
        const target = item?.target;
        const isTargetSet = typeof target === 'string' && target.trim().length > 0;

        if (isTargetSet) {
            overlayOptions.target = target.trim();
        }

        if (typeof item?.frame?.enabled === 'boolean') {
            overlayOptions.frame = { enabled: item.frame.enabled };
        }

        // Copy the assertion switch and a finite wait, rounded to whole milliseconds as the recorder expects.
        const assertions: RecorderOverlayAssertionOptions = {};
        const waitMilliseconds = item?.assertions?.waitMilliseconds;
        const isWaitSet = typeof waitMilliseconds === 'number' && Number.isFinite(waitMilliseconds);

        if (typeof item?.assertions?.enabled === 'boolean') {
            assertions.enabled = item.assertions.enabled;
        }

        if (isWaitSet) {
            assertions.waitMilliseconds = Math.round(waitMilliseconds);
        }

        if (Object.keys(assertions).length > 0) {
            overlayOptions.assertions = assertions;
        }

        // Copy the wait switch and a finite timeout, rounded to whole milliseconds; no upper limit applies.
        const waits: RecorderOverlayWaitOptions = {};
        const timeoutMilliseconds = item?.waits?.timeoutMilliseconds;
        const isTimeoutSet = typeof timeoutMilliseconds === 'number' && Number.isFinite(timeoutMilliseconds);

        if (typeof item?.waits?.enabled === 'boolean') {
            waits.enabled = item.waits.enabled;
        }

        if (isTimeoutSet) {
            waits.timeoutMilliseconds = Math.round(timeoutMilliseconds);
        }

        if (Object.keys(waits).length > 0) {
            overlayOptions.waits = waits;
        }

        // Send nothing when the manifest names no option, so the request body of older manifests stays unchanged.
        return Object.keys(overlayOptions).length > 0
            ? overlayOptions
            : undefined;
    }

    /**
     * Resolves the SAP start values of one manifest recorder entry: `sapLogon` (`path`, `arguments`, `connection`),
     * `scope` (`systemName`, `client`, `sessions`) and `setRecordMode`.
     *
     * @remarks
     * Compute-only: reads the entry and returns a new object. Only a recorder whose driver is `SapDriver` has start
     * values. Only the fields the manifest sets with the expected type are copied; text is trimmed, and blank text
     * and non-text list items are left out, so a missing or mistyped field is never sent and the recorder resolves
     * it from its own environment and settings. The recorder validates the values; the extension only shapes them.
     *
     * @param item - One entry of `settings.recorderSettings.recorders`.
     * @returns The start values to send, or `undefined` for another recorder and when the entry names none.
     */
    public static resolveSapStartOptions(item: any): RecorderSapStartOptions | undefined {
        // Only a SAP recorder reads these values; another recorder would receive them as overlay options.
        const driver = item?.driverParameters?.driver;
        const isSap = typeof driver === 'string' && driver.toLowerCase() === 'sapdriver';

        if (!isSap) {
            return undefined;
        }

        // Reads trimmed text, or nothing for a blank or mistyped value.
        const resolveText = (value: unknown): string | undefined => {
            const isText = typeof value === 'string' && value.trim().length > 0;

            return isText ? value.trim() : undefined;
        };

        // Reads the text items of a list, or nothing for a missing, mistyped or empty list.
        const resolveList = (value: unknown): string[] | undefined => {
            const items = Array.isArray(value)
                ? value.map(resolveText).filter((text): text is string => text !== undefined)
                : [];

            return items.length > 0 ? items : undefined;
        };

        // Copies the defined fields of a part, or nothing when the part names none.
        const resolvePart = <T extends object>(part: T): T | undefined => {
            const entries = Object.entries(part).filter(([, value]) => value !== undefined);

            return entries.length > 0 ? Object.fromEntries(entries) as T : undefined;
        };

        // Shape how SAP Logon starts and which sessions are recorded.
        const sapLogon = resolvePart<RecorderSapLogonOptions>({
            arguments: resolveList(item?.sapLogon?.arguments),
            connection: resolveText(item?.sapLogon?.connection),
            path: resolveText(item?.sapLogon?.path)
        });
        const scope = resolvePart<RecorderSapScopeOptions>({
            client: resolveText(item?.scope?.client),
            sessions: resolveList(item?.scope?.sessions),
            systemName: resolveText(item?.scope?.systemName)
        });
        const setRecordMode = typeof item?.setRecordMode === 'boolean'
            ? item.setRecordMode
            : undefined;

        // Send nothing when the manifest names no value, so the recorder's own configuration decides.
        return resolvePart<RecorderSapStartOptions>({ sapLogon, scope, setRecordMode });
    }

    /**
     * Saves the editor of a file when it is open with unsaved changes.
     *
     * @remarks
     * The publishers publish and write files only from saved state: an editor with pending edits is
     * saved first, so the edits are never silently skipped. A file that is not open, or has no
     * pending edits, needs nothing.
     *
     * @param filePath - Absolute path of the file.
     * @returns False only when the file had unsaved changes and saving them failed.
     */
    public static async saveOpenDocument(filePath: string): Promise<boolean> {
        // Find the editor document of this file; paths compare case-insensitively, as Windows does.
        const normalizedPath = path.normalize(filePath).toLowerCase();
        const openDocument = vscode.workspace.textDocuments.find((document) => path.normalize(document.uri.fsPath).toLowerCase() === normalizedPath);

        // Nothing is pending when the file is closed or already saved.
        if (!openDocument?.isDirty) {
            return true;
        }

        // Save the pending edits; VS Code reports false when the save did not happen.
        return openDocument.save();
    }

    /**
     * Delays execution for a specified duration.
     *
     * @param ms - The number of milliseconds to wait (default is 1000 ms).
     * 
     * @returns A promise that resolves after the specified delay.
     */
    public static waitAsync(ms = 1000): Promise<void> {
        // Return a new promise that resolves after `ms` milliseconds
        return new Promise<void>(resolve => {
            setTimeout(resolve, ms);
        });
    }

    /**
     * Checks whether a given value is `null` or `undefined`, safely handling any unexpected errors.
     *
     * @param obj - The value to test.
     * 
     * @returns `true` if `obj` is `null`, `undefined`, or if an error occurs during the check; otherwise `false`.
     */
    private static assertUndefinedOrNull(obj: any): boolean {
        try {
            // Return true if obj is strictly null or strictly undefined
            return obj === null || obj === undefined;
        } catch {
            // If any exception is thrown (e.g., obj has a problematic getter), treat it as undefined/null
            return true;
        }
    }

    /**
     * Recursively lists folders and files in a given directory, with optional filtering and sorting.
     *
     * @param folderPath     - Absolute path of the directory to scan.
     * @param excludeFolders - Array of folder names to exclude (case-insensitive). Defaults to [].
     * @param includeFiles   - Array of file extensions (including the dot, e.g. ".TS") to include (case-insensitive).
     *                         If empty, all files are included. Defaults to [].
     * 
     * @returns A sorted array of names (folders first, then files) from the directory,
     *          filtered according to the provided include/exclude lists.
     */
    private static resolveFilesAndFolders(
        folderPath: string,
        excludeFolders: string[] = [],
        includeFiles: string[] = []): string[] {

        // Helper: sort an array of names alphabetically (A-Z)
        const sortByName = (list: string[]) => {
            return list.sort((n1: string, n2: string) => {
                if (n1 > n2) {
                    return 1;
                }
                if (n1 < n2) {
                    return -1;
                }
                return 0;
            });
        };

        // Initialize results
        let folders: string[] = [];
        let files: string[] = [];

        // If the directory doesn't exist, return empty results immediately
        if (!fs.existsSync(folderPath)) {
            return [...folders, ...files];
        }

        // Normalize filters to uppercase for case-insensitive comparison
        excludeFolders = excludeFolders.map(i => i.toUpperCase());
        includeFiles = includeFiles.map(i => i.toUpperCase());

        // Read all items (files and directories) in the target folder
        const unsorted = fs.readdirSync(folderPath);

        for (const item of unsorted) {
            const fullPath = path.join(folderPath, item);
            const stats = fs.statSync(fullPath);

            if (stats.isDirectory()) {
                // Check if this directory is in the exclusion list
                const isExcluded = excludeFolders.length > 0 && excludeFolders.includes(item.toUpperCase());

                // Skip this folder
                if (isExcluded) {
                    continue;
                }
                folders.push(item);

            } else if (stats.isFile()) {
                // Determine file extension and check inclusion list
                const suffix = path.extname(item).toUpperCase();
                const isIncluded = includeFiles.length === 0 || includeFiles.includes(suffix);

                // Skip this file
                if (!isIncluded) {
                    continue;
                }
                files.push(item);
            }
        }

        // Sort folders and files alphabetically
        folders = sortByName(folders);
        files = sortByName(files);

        // Return combined array: folders first, then files
        return [...folders, ...files];
    }

    /**
     * Constructs the full G4 server endpoint URL from the server configuration.
     *
     * @returns The endpoint URL in the format `<schema>://<host>:<port>`, 
     *          or an empty string if the server configuration is missing.
     */
    private static resolveG4Endpoint(): string {
        // Retrieve server configuration from the project manifest (no default fallback)
        const server = this.resolveG4Server();

        // If server config is absent, return an empty string
        if (!server) {
            return '';
        }

        // Build and return the URL string (e.g., "https://example.com:443")
        return `${server.schema}://${server.host}:${server.port}`;
    }

    /**
     * Retrieves the G4 server configuration from the workspace's project manifest.
     *
     * @returns The `ServerConfiguration` defined under the `G4Server` key in the manifest,
     *          or `undefined` if no manifest or configuration is present.
     */
    private static resolveG4Server(): any {
        // Load the workspace manifest without falling back to the base manifest
        const projectManifest = this.resolveProjectManifest(false);

        // Return the G4Server property if it exists; otherwise returns undefined
        return projectManifest?.g4Server;
    }

    /**
     * Resolves and loads the project's manifest file from the current workspace.
     *
     * @param getDefault - If true (default), falls back to the base manifest when no workspace manifest is found or readable.
     *                     If false, returns `undefined` instead of the default manifest.
     * 
     * @returns The parsed manifest object, or `undefined` if `getDefault` is false and no valid manifest is found.
     */
    private static resolveProjectManifest(getDefault: boolean = true): any {
        // Attempt to get the first workspace folder's file system path
        let workspace = vscode.workspace.workspaceFolders
            ?.map(folder => folder.uri.path)[0];

        // Normalize undefined to empty string for safe string operations
        workspace = workspace ?? '';

        // Determine manifest location:
        // - If the workspace path already ends with 'src', expect manifest.json there
        // - Otherwise, look under 'src/manifest.json'
        let manifest = workspace.endsWith('src')
            ? path.join(workspace, 'manifest.json')
            : path.join(workspace, 'src', 'manifest.json');

        // On Windows URIs, remove leading backslash if present (e.g., '\C:\...')
        manifest = manifest.startsWith('\\')
            ? manifest.substring(1)
            : manifest;

        try {
            // Read manifest file synchronously as UTF-8 text
            const data = fs.readFileSync(manifest, 'utf8');

            // Parse JSON and return the resulting object
            return JSON.parse(data);
        } catch (error: any) {
            // Log the error message for troubleshooting
            console.error('Error reading/parsing manifest:', error?.message ?? error);
        }

        // If reading/parsing failed:
        // - Return the default base manifest if requested
        // - Otherwise return null
        return getDefault
            ? this.newProjectManifest()
            : null;
    }

    /**
     * Loads the base project manifest from the in-code global defaults.
     *
     * @returns The base manifest object used when no workspace manifest exists.
     */
    private static newProjectManifest(): any {
        // Return a clone so callers cannot mutate the shared global constant.
        return structuredClone(Global.BASE_MANIFEST);
    }

    /**
     * Reads the contents of a resource file from the `resources` directory.
     *
     * @param resourceName - The filename of the resource to load (e.g., `"config.json"`).
     * 
     * @returns The file's contents as a UTF-8 string, or an empty string if the file cannot be found or read.
     */
    private static resolveResource(resourceName: string): string {
        try {
            // Determine the project root by moving two levels up from this file's directory
            const directoryPath = path.resolve(__dirname, '..');

            // Resolve namespaced resources first, with legacy flat resources as a fallback.
            const filePath = this.resolveResourcePath(directoryPath, resourceName);

            // Synchronously read the file as UTF-8 text and return its contents
            return fs.readFileSync(filePath, 'utf8');
        } catch (error: any) {
            // If any error occurs (e.g., file not found, permission denied), log the error message
            console.error('Error reading resource:', error?.message ?? error);
        }

        // Return an empty string when the resource cannot be resolved
        return '';
    }

    /**
     * Resolves a resource path from the extension root.
     *
     * @param extensionPath - The extension root path.
     * @param resourceName - A namespaced resource path or legacy flat resource name.
     *
     * @returns The first existing candidate path, or the namespaced candidate for error reporting.
     */
    private static resolveResourcePath(extensionPath: string, resourceName: string): string {
        // Normalize separators so callers can pass web-style resource paths.
        const normalizedResourceName = resourceName.replace(/[\\/]+/g, path.sep);

        // Prefer the new shallow namespaced resource folders, then support old flat resources.
        const candidatePaths = [
            path.join(extensionPath, normalizedResourceName),
            path.join(extensionPath, 'resources', normalizedResourceName)
        ];

        for (const candidatePath of candidatePaths) {
            if (fs.existsSync(candidatePath)) {
                return candidatePath;
            }
        }

        return candidatePaths[0];
    }
}
