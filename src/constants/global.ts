import { G4Client } from '../clients/g4-client';
import { Utilities } from '../extensions/utilities';
import { ExtensionLogger } from '../logging/extensions-logger';
import { Logger } from '../logging/logger';
import { Channels } from './channels';
import * as vscode from 'vscode';
import { G4BrandingService } from '../services/g4-branding-service';

export class Global {
    // The base URL for the G4 Hub API.
    private static _baseHubUrl: string;

    /** The base manifest for the G4 Hub API. */
    public static readonly BASE_MANIFEST: any = {
        "g4Server": {
            "schema": "http",
            "host": "localhost",
            "port": "9944"
        },
        "authentication": {
            "token": ""
        },
        "driverParameters": {
            "driver": "ChromeDriver",
            "driverBinaries": "http://localhost:4444/wd/hub"
        },
        "settings": {
            "automationSettings": {
                "loadTimeout": 60000,
                "maxParallel": 1,
                "returnFlatResponse": true,
                "returnStructuredResponse": true,
                "searchTimeout": 15000
            },
            "clientLogConfiguration": {
                "agentLogConfiguration": {
                    "enabled": true,
                    "interval": 1000
                },
                "logLevel": "information",
                "sourceOptions": {
                    "filter": "include",
                    "sources": []
                }
            },
            "clientReportSettings": {
                "autoView": true,
                "reportsFolder": ".",
                "saveReports": true
            },
            "autonomousSettings": {
                "harnesses": [],
                "runsFolder": "autonomous-runs"
            },
            "recorderSettings": {
                "enabled": true,
                "disableChromeNetworkSandbox": false,
                "useSandbox": false,
                "recorders": [
                    {
                        "enabled": false,
                        "mode": "standard",
                        "useOffset": false,
                        "excludeDomContext": true,
                        "excludeEvents": [],
                        "target": "Hover",
                        "frame": {
                            "enabled": true
                        },
                        "assertions": {
                            "enabled": true,
                            "waitMilliseconds": 1500
                        },
                        "waits": {
                            "enabled": true,
                            "timeoutMilliseconds": 10000
                        },
                        "schema": "http",
                        "host": "localhost",
                        "port": "9955",
                        "driverParameters": {
                            "capabilities": {
                                "alwaysMatch": {
                                    "browserName": "Uia",
                                    "uia:options": {
                                        "label": "machine-a"
                                    }
                                }
                            },
                            "driver": "UiaDriver",
                            "driverBinaries": "http://localhost:4444/wd/hub",
                            "firstMatch": [
                                {}
                            ]
                        },
                        "thinkTimeSettings": {
                            "enabled": true,
                            "maxThinkTime": 10000,
                            "minThinkTime": 3000
                        },
                        "preScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        },
                        "postScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        }
                    },
                    {
                        "enabled": false,
                        "mode": "standard",
                        "useOffset": false,
                        "excludeDomContext": true,
                        "excludeEvents": [
                            {
                                "name": "SubmitForm"
                            }
                        ],
                        "target": "Hover",
                        "frame": {
                            "enabled": true
                        },
                        "assertions": {
                            "enabled": true,
                            "waitMilliseconds": 1500
                        },
                        "waits": {
                            "enabled": true,
                            "timeoutMilliseconds": 10000
                        },
                        "schema": "http",
                        "host": "localhost",
                        "port": "9956",
                        "driverParameters": {
                            "capabilities": {
                                "alwaysMatch": {
                                    "browserName": "chrome",
                                    "goog:chromeOptions": {
                                        "binary": String.raw`C:\g4-sandbox\browsers\chrome\chrome.exe`,
                                        "args": [
                                            "--disable-gpu"
                                        ]
                                    }
                                }
                            },
                            "driver": "ChromeDriver",
                            "driverBinaries": "http://localhost:4444/wd/hub",
                            "firstMatch": [
                                {}
                            ]
                        },
                        "thinkTimeSettings": {
                            "enabled": false,
                            "maxThinkTime": 10000,
                            "minThinkTime": 3000
                        },
                        "preScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        },
                        "postScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        }
                    },
                    {
                        "enabled": false,
                        "mode": "standard",
                        "useOffset": false,
                        "excludeDomContext": true,
                        "excludeEvents": [],
                        "schema": "http",
                        "host": "localhost",
                        "port": "9957",
                        "driverParameters": {
                            "capabilities": {
                                "alwaysMatch": {
                                    "sap:options": {}
                                }
                            },
                            "driver": "SapDriver",
                            "driverBinaries": "http://localhost:5556/wd/hub",
                            "firstMatch": [
                                {}
                            ]
                        },
                        "thinkTimeSettings": {
                            "enabled": false,
                            "maxThinkTime": 10000,
                            "minThinkTime": 3000
                        },
                        "preScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        },
                        "postScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        }
                    },
                    {
                        "enabled": false,
                        "mode": "standard",
                        "useOffset": false,
                        "excludeDomContext": true,
                        "excludeEvents": [],
                        "schema": "http",
                        "host": "localhost",
                        "port": "9958",
                        "driverParameters": {
                            "capabilities": {
                                "alwaysMatch": {
                                    "platformName": "android",
                                    "appium:automationName": "UiAutomator2",
                                    "appium:udid": "",
                                    "appium:appPackage": "",
                                    "appium:appActivity": "",
                                    "appium:app": ""
                                }
                            },
                            "driver": "AndroidDriver",
                            "driverBinaries": "http://localhost:4723",
                            "firstMatch": [
                                {}
                            ]
                        },
                        "thinkTimeSettings": {
                            "enabled": false,
                            "maxThinkTime": 10000,
                            "minThinkTime": 3000
                        },
                        "preScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        },
                        "postScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        }
                    },
                    {
                        "enabled": false,
                        "mode": "standard",
                        "useOffset": false,
                        "excludeDomContext": true,
                        "excludeEvents": [],
                        "schema": "http",
                        "host": "localhost",
                        "port": "9959",
                        "driverParameters": {
                            "capabilities": {
                                "alwaysMatch": {
                                    "swing:options": {
                                        "app": ""
                                    }
                                }
                            },
                            "driver": "SwingDriver",
                            "driverBinaries": "http://localhost:5557",
                            "firstMatch": [
                                {}
                            ]
                        },
                        "thinkTimeSettings": {
                            "enabled": false,
                            "maxThinkTime": 10000,
                            "minThinkTime": 3000
                        },
                        "preScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        },
                        "postScript": {
                            "enabled": false,
                            "shell": "powershell",
                            "script": "",
                            "addToAutomationFlow": false
                        }
                    }
                ]
            },
            "exceptionsSettings": {
                "returnExceptions": true
            },
            "queueManagerSettings": {
                "properties": null,
                "type": null
            },
            "performancePointsSettings": {
                "returnPerformancePoints": true
            },
            "pluginsSettings": {
                "externalRepositories": [],
                "forceRuleReference": true
            },
            "screenshotsSettings": {
                "convertToBase64": false,
                "onExceptionOnly": false,
                "outputFolder": ".",
                "returnScreenshots": false
            }
        }
    };

    /**
     * Gets the base URL for the G4 Hub API.
     *
     * Behavior:
     * - Returns the cached base hub URL when it is already set.
     * - Resolves the URL from the extension configuration when missing.
     * - Falls back to the local G4 Hub default URL when no configured value exists.
     *
     * Used to construct API endpoints for communication with the G4 Hub.
     *
     * @returns The base URL used to communicate with the G4 Hub API.
     */
    public static get baseHubUrl(): string {
        // Resolve and cache the base hub URL only when it was not already initialized.
        if (!this._baseHubUrl) {
            this._baseHubUrl = Utilities.getG4Endpoint() || 'http://localhost:9944';
        }

        // Return the cached G4 Hub base URL.
        return this._baseHubUrl;
    }

    /**
     * Sets the base URL for the G4 Hub API.
     *
     * This allows callers to override the cached hub URL manually.
     * The value is stored as-is and is not validated or normalized here.
     *
     * @param value - The new base URL to use for the G4 Hub API.
     */
    public static set baseHubUrl(value: string) {
        // Store the provided hub URL so future reads use this value.
        this._baseHubUrl = value;
    }

    /**
     * Creates a G4 API client using the configured G4 Hub base URL.
     *
     * Behavior:
     * - Uses the resolved G4 Hub base URL.
     * - Creates and returns a new G4Client when the URL exists.
     * - Logs, shows a warning, and throws an error when the URL is missing.
     *
     * @returns A new G4Client instance configured with the G4 Hub base URL.
     * @throws Error when the G4 Hub URL is not configured.
     */
    public static get g4Client(): G4Client {
        // Resolve the configured G4 Hub base URL.
        const baseHubUrl = this.baseHubUrl;

        // If the hub URL exists, create a client using that URL.
        if (baseHubUrl) {
            return new G4Client(baseHubUrl);
        }

        // Build a clear configuration error message for logs and the VS Code UI.
        const message = G4BrandingService.getText('{hub} URL is not set. ') +
            'Please configure the "g4Server" settings in ' +
            G4BrandingService.getText('your manifest and reload the extension to connect to the {hub} API.');

        // Write the warning to the extension logger.
        this.logger.warning(message);

        // Show the warning in the VS Code UI.
        vscode.window.showWarningMessage(message);

        // Stop execution because the client cannot be created safely without a URL.
        throw new Error(message);
    }

    /**
     * The logger instance for the extension.
     * This is used to log messages to the VS Code Output panel.
     */
    public static get logger(): Logger {
        return new ExtensionLogger(Channels.extension, 'ExtensionLogger', Utilities.getLogSettings());
    }
}
