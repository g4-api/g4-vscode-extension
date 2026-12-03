<#
.SYNOPSIS
    Plans, records, and reports the scenarios of one G4 autonomous run.

.DESCRIPTION
    The G4 VS Code extension copies this script into every autonomous run folder. The agent that explores the
    application calls it to record each scenario on its own: it adds scenarios to the plan, starts a G4 Hub
    recording right before it performs a scenario, stops it right after (the flow is saved into the scenario's
    folder), and reports the scenario's result.

    The script keeps the run ledger (ledger.json in the run folder) up to date after every call, so the
    extension can report each stopped recording and so a run that ends early can still be closed. Only one
    recording is open at a time, because the recorders capture the whole desktop. A scenario gets its folder
    (scenarios/NN-name) when its first recording starts, numbered in recording order, so the folders match the
    flows of the run result.

    The Hub endpoint, the recorders, and each recorder's excluded events (actions such as SubmitForm that are
    removed from the saved flow) and DOM context setting come from recording-request.json in the run folder. The G4
    authentication comes from the G4_AUTONOMOUS_AUTHENTICATION environment variable and is never printed.

    Exit codes: 0 success, 1 the call is not valid in the run's current state (or the run folder is not usable),
    2 the G4 Hub failed the request.

.PARAMETER Action
    What to do:
    plan   - add -Scenario to the plan (does nothing when it is already planned).
    start  - start recording -Scenario (it is planned when it is not yet). Returns once the recorders record.
    stop   - stop the open recording and save its flow (-Scenario is optional and must match when given).
    result - record the -Status and optional -Note of -Scenario.
    status - print every scenario with its recording state and result.

.PARAMETER Scenario
    The scenario name, for example "Create purchase order". Names are compared without regard to case.
    Required by plan, start, and result; optional for stop; ignored by status. Default: empty.

.PARAMETER Status
    The scenario result for the result action: passed, failed, or skipped. Ignored by the other actions.
    Default: passed.

.PARAMETER Note
    An optional short note for the result action, for example why a scenario failed. Ignored by the other
    actions. Default: empty.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\g4-recorder.ps1 -Action start -Scenario "Create purchase order"

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\g4-recorder.ps1 -Action result -Scenario "Create purchase order" -Status passed

.INPUTS
    None.

.OUTPUTS
    System.String. One readable line per outcome; the exit code tells success from failure.

.NOTES
    Runs in Windows PowerShell 5.1 and pwsh. Writes only inside the folder that holds this script.
#>
#Requires -Version 5.1
[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('plan', 'start', 'stop', 'result', 'status')]
    [string]$Action,

    [Parameter()]
    [string]$Scenario = '',

    [Parameter()]
    [ValidateSet('passed', 'failed', 'skipped')]
    [string]$Status = 'passed',

    [Parameter()]
    [string]$Note = ''
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

# The run folder is the folder of this script; every file the script reads or writes lives in it.
$script:RunFolder = $PSScriptRoot
$script:LedgerPath = Join-Path -Path $script:RunFolder -ChildPath 'ledger.json'
$script:RequestPath = Join-Path -Path $script:RunFolder -ChildPath 'recording-request.json'

# Exit codes the agent can act on.
$script:ExitCodeInvalidState = 1
$script:ExitCodeHubFailure = 2

# Starting waits for every recorder to connect; stopping flushes and converts the flow. Both can take a while.
$script:HubTimeoutSeconds = 120

function Add-LedgerScenario {
    <#
    .SYNOPSIS
        Adds a planned scenario to the ledger.

    .PARAMETER Ledger
        The ledger.

    .PARAMETER Name
        The scenario name.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. The new scenario.
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Ledger,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    # Number the scenario after the existing ones; its folder is given when its first recording starts.
    $index = @($Ledger.scenarios).Count + 1

    $ledgerScenario = [pscustomobject]@{
        error = ''
        flowPath = ''
        folder = ''
        index = $index
        name = $Name
        note = ''
        recording = 'planned'
        result = 'pending'
        ruleCount = 0
        sessionId = ''
        startedAt = ''
        stoppedAt = ''
    }

    $Ledger.scenarios = @(@($Ledger.scenarios) + $ledgerScenario)

    return $ledgerScenario
}

function ConvertTo-RecorderOrigin {
    <#
    .SYNOPSIS
        Converts a recorder endpoint into the origin form the Hub reports in its job map.

    .DESCRIPTION
        Mirrors the extension's comparison: an absolute URL becomes scheme://host[:port] without a default port,
        and any other text is only trimmed. Both forms are lower-cased, so a manifest endpoint with a trailing
        slash or an upper-case host still matches the Hub's normalized one.

    .PARAMETER Url
        The recorder endpoint.

    .OUTPUTS
        System.String. The lower-case origin.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory = $true)]
        [AllowEmptyString()]
        [string]$Url
    )

    # Reduce an absolute URL to its scheme, host, and port; text that is not a URL is compared as written.
    $trimmedUrl = $Url.Trim()
    $uri = $null

    if ([System.Uri]::TryCreate($trimmedUrl, [System.UriKind]::Absolute, [ref]$uri)) {
        return $uri.GetLeftPart([System.UriPartial]::Authority).ToLowerInvariant()
    }

    return $trimmedUrl.ToLowerInvariant()
}

function ConvertTo-ScenarioSlug {
    <#
    .SYNOPSIS
        Converts a scenario name into a short folder-name part.

    .PARAMETER Name
        The scenario name.

    .OUTPUTS
        System.String. Lower-case letters, digits, and single hyphens, at most 40 characters.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    # Keep letters and digits, fold everything else into single hyphens, and bound the length.
    $slug = ($Name.ToLowerInvariant() -replace '[^a-z0-9]+', '-').Trim('-')

    if ($slug.Length -gt 40) {
        $slug = $slug.Substring(0, 40).Trim('-')
    }

    if ($slug.Length -eq 0) {
        return 'scenario'
    }

    return $slug
}

function Find-LedgerScenario {
    <#
    .SYNOPSIS
        Finds a scenario of the ledger by name, without regard to case.

    .PARAMETER Ledger
        The ledger.

    .PARAMETER Name
        The scenario name.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. The scenario, or nothing when it is not planned.
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Ledger,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    foreach ($ledgerScenario in @($Ledger.scenarios)) {
        if ([string]::Equals($ledgerScenario.name, $Name, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $ledgerScenario
        }
    }

    return $null
}

function Get-FilteredFlowContent {
    <#
    .SYNOPSIS
        Removes the actions the recorders exclude from a stopped recording's flow.

    .DESCRIPTION
        Each recorder can list actions to drop from its jobs (excludeEvents in the manifest, written by the
        extension into recording-request.json as recorderEventFilters), for example SubmitForm, and leaves the
        Hub's DOM context out of its rules unless excludeDomContext is false. The Hub's job-to-recorder map, read
        from the stopped session's status, tells which jobs each recorder produced.

        The flow is saved byte for byte whenever nothing is removed. When the exclusions cannot be applied (the
        status or the flow cannot be read), the flow is still saved unchanged and the reason is returned, so a
        stop never loses a recording over its filters.

    .PARAMETER RecordingRequest
        The request from Read-RecordingRequest.

    .PARAMETER SessionId
        The stopped Hub session.

    .PARAMETER Response
        The stop response from Invoke-HubRequest.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. Bytes and Text of the flow to save, RemovedCount, and
        Issue (empty when the exclusions were applied or there were none).
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$RecordingRequest,

        [Parameter(Mandatory = $true)]
        [string]$SessionId,

        [Parameter(Mandatory = $true)]
        [psobject]$Response
    )

    # Start from the flow as the Hub sent it; every early exit saves exactly these bytes.
    $content = [pscustomobject]@{
        Bytes = $Response.Bytes
        Issue = ''
        RemovedCount = 0
        Text = $Response.Text
    }

    # Without an excluded name or a recorder that leaves the DOM context out, there is nothing to remove, so the Hub
    # is not asked for the job map. Only an explicit false keeps the DOM context.
    $isAnyExclusion = $false

    foreach ($eventFilter in $RecordingRequest.EventFilters) {
        $excludedEvents = @(Get-PropertyValue -InputObject $eventFilter -Name 'excludeEvents' | Where-Object { $null -ne $_ })
        $excludeDomContext = Get-PropertyValue -InputObject $eventFilter -Name 'excludeDomContext'
        $isDomContextKept = $excludeDomContext -is [bool] -and -not $excludeDomContext

        if ($excludedEvents.Count -gt 0 -or -not $isDomContextKept) {
            $isAnyExclusion = $true
        }
    }

    if (-not $isAnyExclusion) {
        return $content
    }

    # Read the job map the Hub publishes with the stopped status; without it no job can be matched to a recorder.
    $uri = '{0}/api/v4/g4/recordings/{1}' -f $RecordingRequest.HubUrl, $SessionId
    $statusResponse = Invoke-HubRequest -Method 'GET' -Uri $uri

    if ($statusResponse.StatusCode -ne 200) {
        $content.Issue = 'The excluded events were not applied: ' + (Get-HubFailureMessage -Response $statusResponse)
        return $content
    }

    # Parse both answers; a shape that cannot be read keeps the flow unchanged.
    try {
        $flow = ConvertFrom-Json -InputObject $Response.Text
        $recordingStatus = ConvertFrom-Json -InputObject $statusResponse.Text
    }
    catch {
        $content.Issue = 'The excluded events were not applied: the flow or the recording status could not be read.'
        return $content
    }

    # Remove the excluded actions and the left-out DOM context; when nothing changed, the original bytes are kept.
    $jobs = @(Get-PropertyValue -InputObject $recordingStatus -Name 'jobs' | Where-Object { $null -ne $_ })
    $removedCount = Remove-ExcludedRule -Flow $flow -Jobs $jobs -EventFilters $RecordingRequest.EventFilters
    $clearedCount = Remove-DomContext -Flow $flow -Jobs $jobs -EventFilters $RecordingRequest.EventFilters

    if ($removedCount -eq 0 -and $clearedCount -eq 0) {
        return $content
    }

    # Serialize the filtered flow as compact UTF-8 without a byte order mark, like the Hub's own answer.
    $flowText = ConvertTo-Json -InputObject $flow -Depth 100 -Compress
    $content.Bytes = (New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false).GetBytes($flowText)
    $content.RemovedCount = $removedCount
    $content.Text = $flowText

    return $content
}

function Get-HubFailureMessage {
    <#
    .SYNOPSIS
        Describes a failed Hub request with the Hub's own explanation.

    .PARAMETER Response
        The response returned by Invoke-HubRequest.

    .OUTPUTS
        System.String. The status code and the problem detail, title, or body text.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Response
    )

    # An unreachable Hub has no body to explain it.
    if ($Response.StatusCode -eq 0) {
        return "The G4 Hub could not be reached: $($Response.Text)"
    }

    # Prefer the problem-details detail, then its title, then the raw text.
    $reason = $Response.Text

    try {
        $problem = ConvertFrom-Json -InputObject $Response.Text
        $detailValue = Get-PropertyValue -InputObject $problem -Name 'detail'
        $titleValue = Get-PropertyValue -InputObject $problem -Name 'title'

        if ("$detailValue".Length -gt 0) {
            $reason = "$detailValue"
        }
        elseif ("$titleValue".Length -gt 0) {
            $reason = "$titleValue"
        }
    }
    catch {
        $reason = $Response.Text
    }

    return "The G4 Hub answered $($Response.StatusCode): $reason"
}

function Get-OpenScenario {
    <#
    .SYNOPSIS
        Gets the scenario that is recording, if any.

    .PARAMETER Ledger
        The ledger.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. The recording scenario, or nothing.
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Ledger
    )

    foreach ($ledgerScenario in @($Ledger.scenarios)) {
        if ($ledgerScenario.recording -eq 'recording') {
            return $ledgerScenario
        }
    }

    return $null
}

function Get-PropertyValue {
    <#
    .SYNOPSIS
        Reads a property of a parsed JSON object, or nothing when it is absent.

    .DESCRIPTION
        Strict mode throws when a missing property is read, so every optional field of a Hub answer or a
        flow is read through this function.

    .PARAMETER InputObject
        The object; nothing yields nothing.

    .PARAMETER Name
        The property name.

    .OUTPUTS
        System.Object. The property value, or nothing.
    #>
    [CmdletBinding()]
    param(
        [Parameter()]
        [AllowNull()]
        [object]$InputObject,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    if ($null -eq $InputObject) {
        return $null
    }

    $property = $InputObject.PSObject.Properties[$Name]

    if ($null -eq $property) {
        return $null
    }

    return $property.Value
}

function Get-RecorderFlowJob {
    <#
    .SYNOPSIS
        Returns the flow jobs the Hub's job map assigns to one recorder.

    .DESCRIPTION
        Mirrors the extension's lookup: endpoints are compared as origins, and the map's zero-based index addresses
        a job of the flow's only stage. An index that is not a whole number inside the flow is a malformed answer
        and is skipped.

    .PARAMETER Flow
        The parsed flow.

    .PARAMETER Jobs
        The Hub's job map entries (baseUrl, id, index).

    .PARAMETER BaseUrl
        The recorder endpoint.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. Each flow job of the recorder, in job-map order.
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Flow,

        [Parameter(Mandatory = $true)]
        [AllowEmptyCollection()]
        [object[]]$Jobs,

        [Parameter(Mandatory = $true)]
        [AllowEmptyString()]
        [string]$BaseUrl
    )

    # Recorded flows hold one stage; a flow without one has no jobs to return.
    $stages = @(Get-PropertyValue -InputObject $Flow -Name 'stages' | Where-Object { $null -ne $_ })

    if ($stages.Count -eq 0) {
        return
    }

    $flowJobs = @(Get-PropertyValue -InputObject $stages[0] -Name 'jobs' | Where-Object { $null -ne $_ })
    $origin = ConvertTo-RecorderOrigin -Url $BaseUrl

    foreach ($job in $Jobs) {
        $jobOrigin = ConvertTo-RecorderOrigin -Url "$(Get-PropertyValue -InputObject $job -Name 'baseUrl')"
        $jobIndex = Get-PropertyValue -InputObject $job -Name 'index'

        # The map index must be a whole number inside the flow; a boolean or text index is a malformed answer.
        $isIndexNumber = $jobIndex -is [int] -or $jobIndex -is [long]
        $isIndexInFlow = $isIndexNumber -and $jobIndex -ge 0 -and $jobIndex -lt $flowJobs.Count
        $isRecorderJob = $jobOrigin -eq $origin -and $isIndexInFlow

        if ($isRecorderJob) {
            Write-Output -InputObject $flowJobs[[int]$jobIndex]
        }
    }
}

function Get-RuleCount {
    <#
    .SYNOPSIS
        Counts the rules of a recorded flow.

    .PARAMETER FlowText
        The flow JSON.

    .OUTPUTS
        System.Int32. The number of rules across every stage and job; 0 when the flow cannot be read.
    #>
    [CmdletBinding()]
    [OutputType([int])]
    param(
        [Parameter(Mandatory = $true)]
        [string]$FlowText
    )

    # The count is informational only, so a flow of an unexpected shape counts 0 instead of failing the stop.
    try {
        $flow = ConvertFrom-Json -InputObject $FlowText
        $ruleCount = 0

        foreach ($stage in @(Get-PropertyValue -InputObject $flow -Name 'stages')) {
            foreach ($job in @(Get-PropertyValue -InputObject $stage -Name 'jobs')) {
                $ruleCount += @(Get-PropertyValue -InputObject $job -Name 'rules' | Where-Object { $null -ne $_ }).Count
            }
        }

        return $ruleCount
    }
    catch {
        return 0
    }
}

function Get-ScenarioFolderPath {
    <#
    .SYNOPSIS
        Resolves a scenario folder and refuses one outside the run folder.

    .PARAMETER Folder
        The scenario folder from the ledger, relative to the run folder.

    .OUTPUTS
        System.String. The absolute folder path.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory = $true)]
        [string]$Folder
    )

    # The ledger can be edited by hand, so a folder that climbs out of the run folder is refused.
    $runFolderPath = [System.IO.Path]::GetFullPath($script:RunFolder).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    $folderPath = [System.IO.Path]::GetFullPath((Join-Path -Path $script:RunFolder -ChildPath $Folder))

    if (-not $folderPath.StartsWith($runFolderPath, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "The scenario folder '$Folder' is outside the run folder."
    }

    return $folderPath
}

function Invoke-HubRequest {
    <#
    .SYNOPSIS
        Sends one request to the G4 Hub recordings API.

    .DESCRIPTION
        Uses HttpClient so success and failure bodies are read the same way in Windows PowerShell and pwsh.
        Never throws for an HTTP failure; the caller decides from the status code. A status code of 0 means
        the Hub could not be reached or did not answer in time.

    .PARAMETER Method
        GET or POST.

    .PARAMETER Uri
        The absolute request URI.

    .PARAMETER Body
        The JSON body; empty for none.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. StatusCode, Bytes (the raw body), and Text.
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [ValidateSet('GET', 'POST')]
        [string]$Method,

        [Parameter(Mandatory = $true)]
        [string]$Uri,

        [Parameter()]
        [string]$Body = ''
    )

    # Load the HTTP client; Windows PowerShell does not load it by default.
    Add-Type -AssemblyName System.Net.Http

    $client = New-Object -TypeName System.Net.Http.HttpClient
    $client.Timeout = [System.TimeSpan]::FromSeconds($script:HubTimeoutSeconds)
    $request = $null
    $response = $null

    try {
        # Build the request with a UTF-8 JSON body when one is given.
        $request = New-Object -TypeName System.Net.Http.HttpRequestMessage -ArgumentList @(
            (New-Object -TypeName System.Net.Http.HttpMethod -ArgumentList $Method),
            $Uri
        )

        if ($Body.Length -gt 0) {
            $request.Content = New-Object -TypeName System.Net.Http.StringContent -ArgumentList @(
                $Body,
                [System.Text.Encoding]::UTF8,
                'application/json'
            )
        }

        # Send and read the raw body, so a flow is saved byte for byte.
        $response = $client.SendAsync($request).GetAwaiter().GetResult()
        $bytes = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()

        return [pscustomobject]@{
            Bytes = $bytes
            StatusCode = [int]$response.StatusCode
            Text = [System.Text.Encoding]::UTF8.GetString($bytes)
        }
    }
    catch {
        # An unreachable Hub or a timeout is reported as status 0 with the reason.
        return [pscustomobject]@{
            Bytes = [byte[]]@()
            StatusCode = 0
            Text = $_.Exception.Message
        }
    }
    finally {
        # Release the response, the request, and the connection on every path.
        if ($null -ne $response) {
            $response.Dispose()
        }

        if ($null -ne $request) {
            $request.Dispose()
        }

        $client.Dispose()
    }
}

function New-ActionResult {
    <#
    .SYNOPSIS
        Creates the outcome of an action: its exit code and the lines to print.

    .PARAMETER ExitCode
        The exit code of the action.

    .PARAMETER Message
        The lines to print, in order.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. ExitCode and Messages.
    #>
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '', Justification = 'Creates an in-memory result only.')]
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [int]$ExitCode,

        [Parameter(Mandatory = $true)]
        [string[]]$Message
    )

    return [pscustomobject]@{
        ExitCode = $ExitCode
        Messages = $Message
    }
}

function Read-Ledger {
    <#
    .SYNOPSIS
        Reads the run ledger, or returns an empty one.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. The ledger with a scenarios array.
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param()

    # A run starts without scenarios; the extension writes an empty ledger, but a missing one is fine too.
    if (-not (Test-Path -LiteralPath $script:LedgerPath)) {
        return [pscustomobject]@{
            scenarios = @()
            version = 1
        }
    }

    # Read the ledger and keep scenarios an array even when the file holds none or one.
    $ledgerText = [System.IO.File]::ReadAllText($script:LedgerPath, [System.Text.Encoding]::UTF8)
    $ledger = ConvertFrom-Json -InputObject $ledgerText
    $ledgerScenarios = @(Get-PropertyValue -InputObject $ledger -Name 'scenarios' | Where-Object { $null -ne $_ })

    return [pscustomobject]@{
        scenarios = $ledgerScenarios
        version = 1
    }
}

function Read-RecordingRequest {
    <#
    .SYNOPSIS
        Reads the Hub endpoint and the start request prepared by the extension.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. HubUrl, Request, and EventFilters (the recorders'
        excluded events, which are applied to saved flows and never sent to the Hub).
    #>
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param()

    # Read the request the extension wrote; both the Hub endpoint and the request body are required.
    $requestText = [System.IO.File]::ReadAllText($script:RequestPath, [System.Text.Encoding]::UTF8)
    $requestFile = ConvertFrom-Json -InputObject $requestText
    $hubUrl = "$(Get-PropertyValue -InputObject $requestFile -Name 'hubUrl')".TrimEnd('/')
    $request = Get-PropertyValue -InputObject $requestFile -Name 'request'

    if ($hubUrl.Length -eq 0 -or $null -eq $request) {
        throw 'recording-request.json has no hubUrl or no request.'
    }

    # Attach the authentication from the environment; it is never written to the run folder. A malformed value
    # is reported without its text, since the parser's message would quote the secret.
    $authentication = [pscustomobject]@{
        token = ''
    }

    if (-not [string]::IsNullOrEmpty($env:G4_AUTONOMOUS_AUTHENTICATION)) {
        try {
            $authentication = ConvertFrom-Json -InputObject $env:G4_AUTONOMOUS_AUTHENTICATION
        }
        catch {
            throw 'The G4_AUTONOMOUS_AUTHENTICATION environment variable is not valid JSON.'
        }
    }

    $request | Add-Member -MemberType NoteProperty -Name 'authentication' -Value $authentication -Force

    # The recorders' excluded events travel next to the Hub request; a request file without them excludes nothing.
    $eventFilters = @(Get-PropertyValue -InputObject $requestFile -Name 'recorderEventFilters' | Where-Object { $null -ne $_ })

    return [pscustomobject]@{
        EventFilters = $eventFilters
        HubUrl = $hubUrl
        Request = $request
    }
}

function Remove-DomContext {
    <#
    .SYNOPSIS
        Removes the Hub's DOM context from the rules of every recorder that leaves it out of the flow.

    .DESCRIPTION
        The Hub copies the Chromium recorder's markup snapshot into each element rule's capabilities (domContext
        and domContextLength) for AI clients. A recorder whose excludeDomContext is not false has both removed from
        its jobs, and a capabilities object left empty is removed too. A missing setting leaves the context out,
        like a manifest without it. Jobs the job map does not list are never touched.

    .PARAMETER Flow
        The parsed flow; its rules are changed in place.

    .PARAMETER Jobs
        The Hub's job map entries (baseUrl, id, index).

    .PARAMETER EventFilters
        The recorders' filters (baseUrl, excludeDomContext, excludeEvents).

    .OUTPUTS
        System.Int32. The number of rules whose DOM context was removed.
    #>
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '', Justification = 'Changes only the in-memory flow object; there is no -WhatIf contract.')]
    [CmdletBinding()]
    [OutputType([int])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Flow,

        [Parameter(Mandatory = $true)]
        [AllowEmptyCollection()]
        [object[]]$Jobs,

        [Parameter(Mandatory = $true)]
        [AllowEmptyCollection()]
        [object[]]$EventFilters
    )

    $clearedCount = 0

    foreach ($eventFilter in $EventFilters) {
        # Only an explicit false keeps the context; a missing or other value leaves it out.
        $excludeDomContext = Get-PropertyValue -InputObject $eventFilter -Name 'excludeDomContext'
        $isDomContextKept = $excludeDomContext -is [bool] -and -not $excludeDomContext

        if ($isDomContextKept) {
            continue
        }

        # Visit every rule of the jobs the Hub's job map assigns to this recorder.
        $baseUrl = "$(Get-PropertyValue -InputObject $eventFilter -Name 'baseUrl')"

        foreach ($flowJob in @(Get-RecorderFlowJob -Flow $Flow -Jobs $Jobs -BaseUrl $baseUrl)) {
            foreach ($rule in @(Get-PropertyValue -InputObject $flowJob -Name 'rules' | Where-Object { $null -ne $_ })) {
                # A rule without a capabilities object, or without either context field, keeps its shape.
                $capabilities = Get-PropertyValue -InputObject $rule -Name 'capabilities'
                $isCapabilitiesObject = $capabilities -is [System.Management.Automation.PSCustomObject]
                $isContextPresent = $isCapabilitiesObject -and (
                    $null -ne $capabilities.PSObject.Properties['domContext'] -or
                    $null -ne $capabilities.PSObject.Properties['domContextLength'])

                if (-not $isContextPresent) {
                    continue
                }

                # Drop both fields, and the capabilities object itself once nothing else is left in it.
                $capabilities.PSObject.Properties.Remove('domContext')
                $capabilities.PSObject.Properties.Remove('domContextLength')
                $clearedCount++

                if (@($capabilities.PSObject.Properties).Count -eq 0) {
                    $rule.PSObject.Properties.Remove('capabilities')
                }
            }
        }
    }

    return $clearedCount
}

function Remove-ExcludedRule {
    <#
    .SYNOPSIS
        Removes each recorder's excluded actions from the jobs it produced.

    .DESCRIPTION
        Mirrors the extension's filter: an exclusion names the action as it appears in the flow (the rule's
        pluginName), names are compared without case, and an exclusion applies only to the jobs the Hub's job
        map assigns to the declaring recorder. Jobs the map does not list are never touched.

    .PARAMETER Flow
        The parsed flow; its job rules are replaced in place.

    .PARAMETER Jobs
        The Hub's job map entries (baseUrl, id, index).

    .PARAMETER EventFilters
        The recorders' exclusions (baseUrl, excludeEvents).

    .OUTPUTS
        System.Int32. The number of actions removed.
    #>
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '', Justification = 'Changes only the in-memory flow object; there is no -WhatIf contract.')]
    [CmdletBinding()]
    [OutputType([int])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Flow,

        [Parameter(Mandatory = $true)]
        [AllowEmptyCollection()]
        [object[]]$Jobs,

        [Parameter(Mandatory = $true)]
        [AllowEmptyCollection()]
        [object[]]$EventFilters
    )

    # Excluded names are compared without case, like the extension's filter.
    $nameComparer = [System.StringComparer]::OrdinalIgnoreCase
    $removedCount = 0

    foreach ($eventFilter in $EventFilters) {
        # Collect the recorder's excluded names; a recorder without any keeps every action.
        $excludedNames = New-Object -TypeName 'System.Collections.Generic.HashSet[string]' -ArgumentList @($nameComparer)

        foreach ($exclusion in @(Get-PropertyValue -InputObject $eventFilter -Name 'excludeEvents' | Where-Object { $null -ne $_ })) {
            $exclusionName = Get-PropertyValue -InputObject $exclusion -Name 'name'
            $isExclusionNamed = $exclusionName -is [string] -and $exclusionName.Trim().Length -gt 0

            if ($isExclusionNamed) {
                $null = $excludedNames.Add($exclusionName.Trim())
            }
        }

        if ($excludedNames.Count -eq 0) {
            continue
        }

        # Visit only the jobs the Hub's job map assigns to this recorder.
        $baseUrl = "$(Get-PropertyValue -InputObject $eventFilter -Name 'baseUrl')"

        foreach ($flowJob in @(Get-RecorderFlowJob -Flow $Flow -Jobs $Jobs -BaseUrl $baseUrl)) {
            # Keep every rule whose plugin is not excluded and count the dropped ones.
            $keptRules = New-Object -TypeName 'System.Collections.Generic.List[object]'
            $rules = @(Get-PropertyValue -InputObject $flowJob -Name 'rules' | Where-Object { $null -ne $_ })

            foreach ($rule in $rules) {
                $pluginName = Get-PropertyValue -InputObject $rule -Name 'pluginName'
                $isExcludedRule = $pluginName -is [string] -and $excludedNames.Contains($pluginName)

                if ($isExcludedRule) {
                    $removedCount++
                    continue
                }

                $keptRules.Add($rule)
            }

            # Replace the rules with a plain array, which serializes as a JSON array in both PowerShell editions.
            if ($keptRules.Count -ne $rules.Count) {
                $flowJob.rules = $keptRules.ToArray()
            }
        }
    }

    return $removedCount
}

function Save-Ledger {
    <#
    .SYNOPSIS
        Writes the ledger atomically, so the extension never reads half a file or finds none.

    .PARAMETER Ledger
        The ledger.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Ledger
    )

    # Write a temporary file next to the ledger.
    $ledgerText = ConvertTo-Json -InputObject $Ledger -Depth 6
    $temporaryPath = Join-Path -Path $script:RunFolder -ChildPath 'ledger.json.tmp'
    $encoding = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false

    try {
        [System.IO.File]::WriteAllText($temporaryPath, $ledgerText, $encoding)

        # Swap it in with one file-system operation; File.Replace keeps the ledger present throughout. No backup
        # is kept: PowerShell turns $null into an empty path for a string argument, so NullString passes a real null.
        if (Test-Path -LiteralPath $script:LedgerPath) {
            [System.IO.File]::Replace($temporaryPath, $script:LedgerPath, [NullString]::Value)
        }
        else {
            [System.IO.File]::Move($temporaryPath, $script:LedgerPath)
        }
    }
    finally {
        # A failed swap leaves no temporary file behind.
        if (Test-Path -LiteralPath $temporaryPath) {
            Remove-Item -LiteralPath $temporaryPath -Force
        }
    }
}

function Start-ScenarioRecording {
    <#
    .SYNOPSIS
        Starts the Hub recording of one scenario.

    .PARAMETER Ledger
        The ledger.

    .PARAMETER Name
        The scenario name; planned first when it is not yet.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. The action result from New-ActionResult.
    #>
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '', Justification = 'Agent command-line tool; there is no -WhatIf contract.')]
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Ledger,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    # One recording at a time: the recorders capture the whole desktop.
    $openScenario = Get-OpenScenario -Ledger $Ledger

    if ($null -ne $openScenario) {
        return New-ActionResult -ExitCode $script:ExitCodeInvalidState -Message ("Scenario '$($openScenario.name)' is still recording. Stop it before starting another.")
    }

    # Plan the scenario on first use, so start alone is enough.
    $ledgerScenario = Find-LedgerScenario -Ledger $Ledger -Name $Name

    if ($null -eq $ledgerScenario) {
        $ledgerScenario = Add-LedgerScenario -Ledger $Ledger -Name $Name
    }

    # Ask the Hub to start; it answers once every recorder is connected.
    $recordingRequest = Read-RecordingRequest
    $body = ConvertTo-Json -InputObject $recordingRequest.Request -Depth 20 -Compress
    $uri = '{0}/api/v4/g4/recordings' -f $recordingRequest.HubUrl
    $response = Invoke-HubRequest -Method 'POST' -Uri $uri -Body $body
    $isStarted = $response.StatusCode -eq 201 -or $response.StatusCode -eq 200

    # Read the session from the answer; an answer without one is a Hub failure.
    $recordingStatus = $null

    if ($isStarted) {
        try {
            $recordingStatus = ConvertFrom-Json -InputObject $response.Text
        }
        catch {
            $recordingStatus = $null
        }
    }

    $sessionId = "$(Get-PropertyValue -InputObject $recordingStatus -Name 'id')"

    # A refused start leaves the scenario not recording, with the reason kept for the extension.
    if (-not $isStarted -or $sessionId.Length -eq 0) {
        $message = Get-HubFailureMessage -Response $response
        $ledgerScenario.recording = 'failed'
        $ledgerScenario.error = $message
        Save-Ledger -Ledger $Ledger

        return New-ActionResult -ExitCode $script:ExitCodeHubFailure -Message ("Recording did not start for '$Name'. $message")
    }

    # Give a scenario its folder on its first recording, numbered after the scenarios recorded before it, so the
    # folders follow the order of the run result's flows.
    if ("$($ledgerScenario.folder)".Length -eq 0) {
        $recordedCount = @($Ledger.scenarios | Where-Object { "$($_.folder)".Length -gt 0 }).Count
        $ledgerScenario.folder = 'scenarios/{0:D2}-{1}' -f ($recordedCount + 1), (ConvertTo-ScenarioSlug -Name $Name)
    }

    # Keep the session so stop (or the extension, after an early end) can close it.
    $ledgerScenario.recording = 'recording'
    $ledgerScenario.sessionId = $sessionId
    $ledgerScenario.startedAt = (Get-Date).ToUniversalTime().ToString('o')
    $ledgerScenario.stoppedAt = ''
    $ledgerScenario.error = ''
    Save-Ledger -Ledger $Ledger

    # Report recorders that did not connect; the session still records with the others.
    $messages = New-Object -TypeName System.Collections.Generic.List[string]

    foreach ($recorder in @(Get-PropertyValue -InputObject $recordingStatus -Name 'recorders' | Where-Object { $null -ne $_ })) {
        $recorderError = "$(Get-PropertyValue -InputObject $recorder -Name 'error')"

        if ($recorderError.Length -gt 0) {
            $messages.Add("Warning: recorder $(Get-PropertyValue -InputObject $recorder -Name 'baseUrl') did not start: $recorderError")
        }
    }

    $messages.Add("Recording '$Name'. Perform the scenario now, then stop the recording.")

    return New-ActionResult -ExitCode 0 -Message $messages.ToArray()
}

function Stop-ScenarioRecording {
    <#
    .SYNOPSIS
        Stops the open recording and saves its flow into the scenario folder.

    .PARAMETER Ledger
        The ledger.

    .PARAMETER Name
        The scenario name; empty to stop whichever scenario is recording.

    .OUTPUTS
        System.Management.Automation.PSCustomObject. The action result from New-ActionResult.
    #>
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '', Justification = 'Agent command-line tool; there is no -WhatIf contract.')]
    [CmdletBinding()]
    [OutputType([pscustomobject])]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Ledger,

        [Parameter()]
        [string]$Name = ''
    )

    # Only the open recording can be stopped, and a given name must be that one.
    $openScenario = Get-OpenScenario -Ledger $Ledger

    if ($null -eq $openScenario) {
        return New-ActionResult -ExitCode $script:ExitCodeInvalidState -Message 'No scenario is recording.'
    }

    $isOtherScenario = $Name.Length -gt 0 -and -not [string]::Equals($openScenario.name, $Name, [System.StringComparison]::OrdinalIgnoreCase)

    if ($isOtherScenario) {
        return New-ActionResult -ExitCode $script:ExitCodeInvalidState -Message ("Scenario '$($openScenario.name)' is recording, not '$Name'. Stop '$($openScenario.name)' first.")
    }

    # Stop the session; the Hub flushes the recorders and converts the flow.
    $recordingRequest = Read-RecordingRequest
    $uri = '{0}/api/v4/g4/recordings/{1}/stop' -f $recordingRequest.HubUrl, $openScenario.sessionId
    $response = Invoke-HubRequest -Method 'POST' -Uri $uri

    # An unreachable Hub or a server error may still be recording, so the scenario stays open for a retry.
    $isRetryable = $response.StatusCode -eq 0 -or $response.StatusCode -ge 500

    if ($isRetryable) {
        $message = Get-HubFailureMessage -Response $response
        $openScenario.error = $message
        Save-Ledger -Ledger $Ledger

        return New-ActionResult -ExitCode $script:ExitCodeHubFailure -Message ("Recording of '$($openScenario.name)' could not be stopped yet; run stop again. $message")
    }

    $openScenario.stoppedAt = (Get-Date).ToUniversalTime().ToString('o')

    # An empty recording (204) saves nothing.
    if ($response.StatusCode -eq 204) {
        $openScenario.recording = 'empty'
        $openScenario.error = ''
        Save-Ledger -Ledger $Ledger

        return New-ActionResult -ExitCode 0 -Message ("Recording of '$($openScenario.name)' stopped, but it captured no actions; no flow was saved.")
    }

    # Any other refusal (the Hub lost the session) closes the scenario as failed; it cannot be stopped again.
    if ($response.StatusCode -ne 200) {
        $message = Get-HubFailureMessage -Response $response
        $openScenario.recording = 'failed'
        $openScenario.error = $message
        Save-Ledger -Ledger $Ledger

        return New-ActionResult -ExitCode $script:ExitCodeHubFailure -Message ("Recording of '$($openScenario.name)' could not be stopped. $message")
    }

    # Drop the actions the recorders exclude; a flow with nothing to remove keeps the Hub's bytes.
    $filterArguments = @{
        RecordingRequest = $recordingRequest
        Response = $response
        SessionId = $openScenario.sessionId
    }
    $flowContent = Get-FilteredFlowContent @filterArguments

    # Save the flow into the scenario folder, which must stay inside the run folder.
    $folderPath = Get-ScenarioFolderPath -Folder $openScenario.folder
    $null = New-Item -ItemType Directory -Path $folderPath -Force
    [System.IO.File]::WriteAllBytes((Join-Path -Path $folderPath -ChildPath 'flow.json'), $flowContent.Bytes)

    # Record where the flow is and how many actions it holds.
    $openScenario.recording = 'saved'
    $openScenario.flowPath = '{0}/flow.json' -f $openScenario.folder
    $openScenario.ruleCount = Get-RuleCount -FlowText $flowContent.Text
    $openScenario.error = ''
    Save-Ledger -Ledger $Ledger

    # Tell the agent how many actions were excluded, or why none could be, next to the saved-flow summary.
    $excludedText = ''

    if ($flowContent.RemovedCount -gt 0) {
        $excludedText = ", $($flowContent.RemovedCount) excluded"
    }

    $issueText = ''

    if ($flowContent.Issue.Length -gt 0) {
        $issueText = ' ' + $flowContent.Issue
    }

    return New-ActionResult -ExitCode 0 -Message ("Saved the flow of '$($openScenario.name)' ($($openScenario.ruleCount) actions$excludedText) to $($openScenario.flowPath).$issueText")
}

function Write-LedgerStatus {
    <#
    .SYNOPSIS
        Writes one line per scenario: its number, name, recording state, and result.

    .PARAMETER Ledger
        The ledger.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Ledger
    )

    $ledgerScenarios = @($Ledger.scenarios)

    if ($ledgerScenarios.Count -eq 0) {
        Write-Output 'No scenarios are planned.'
        return
    }

    foreach ($ledgerScenario in $ledgerScenarios) {
        Write-Output ('{0}. {1} - recording: {2}, result: {3}' -f $ledgerScenario.index, $ledgerScenario.name, $ledgerScenario.recording, $ledgerScenario.result)
    }
}

# Every action but stop and status names a scenario.
$isScenarioRequired = $Action -in @('plan', 'start', 'result')

if ($isScenarioRequired -and $Scenario.Trim().Length -eq 0) {
    Write-Output "The $Action action needs -Scenario."
    exit $script:ExitCodeInvalidState
}

$scenarioName = $Scenario.Trim()

# Run the action; each one saves the ledger itself when it changes it. A run folder that cannot be read is
# reported in one line with exit code 1, so the agent never has to read a stack trace.
try {
    $ledger = Read-Ledger

    switch ($Action) {
        'plan' {
            $existingScenario = Find-LedgerScenario -Ledger $ledger -Name $scenarioName

            if ($null -ne $existingScenario) {
                Write-Output "Scenario '$($existingScenario.name)' is already planned as number $($existingScenario.index)."
                exit 0
            }

            # Add the scenario and persist the plan before confirming it.
            $plannedScenario = Add-LedgerScenario -Ledger $ledger -Name $scenarioName
            Save-Ledger -Ledger $ledger
            Write-Output "Planned scenario $($plannedScenario.index): '$scenarioName'."
            exit 0
        }
        'start' {
            $actionResult = Start-ScenarioRecording -Ledger $ledger -Name $scenarioName
            $actionResult.Messages | Write-Output
            exit $actionResult.ExitCode
        }
        'stop' {
            $actionResult = Stop-ScenarioRecording -Ledger $ledger -Name $scenarioName
            $actionResult.Messages | Write-Output
            exit $actionResult.ExitCode
        }
        'result' {
            $resultScenario = Find-LedgerScenario -Ledger $ledger -Name $scenarioName

            if ($null -eq $resultScenario) {
                Write-Output "Scenario '$scenarioName' is not planned."
                exit $script:ExitCodeInvalidState
            }

            # Record the verdict and persist it before confirming it.
            $resultScenario.result = $Status
            $resultScenario.note = $Note.Trim()
            Save-Ledger -Ledger $ledger
            Write-Output "Scenario '$($resultScenario.name)' marked $Status."
            exit 0
        }
        default {
            Write-LedgerStatus -Ledger $ledger
            exit 0
        }
    }
}
catch {
    Write-Output ('The run folder is not usable: {0}' -f $_.Exception.Message)
    exit $script:ExitCodeInvalidState
}
