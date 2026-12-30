param(
    [Parameter(Mandatory = $true)]
    [string]$RequestFile
)

# Local Power BI Desktop bridge for the DSH Power BI Control plugin.
# Windows PowerShell 5.1 compatible. All input arrives through a UTF-8 JSON
# request file, and exactly one JSON result line is written to stdout.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$script:AdomdPath = $null
$script:AdomdAssembly = $null
$script:TabularPath = $null
$script:TabularAssembly = $null
$script:DataTypes = @{
    1 = 'Automatic'; 2 = 'String'; 6 = 'Int64'; 8 = 'Double'; 9 = 'DateTime';
    10 = 'Decimal'; 11 = 'Boolean'; 17 = 'Binary'; 19 = 'Unknown'; 20 = 'Variant'
}
$script:CrossFilter = @{ 1 = 'OneDirection'; 2 = 'BothDirections'; 3 = 'Automatic' }
$script:Cardinality = @{ 1 = 'One'; 2 = 'Many' }
$script:RefreshTypes = @{
    full = 'Full'; clearvalues = 'ClearValues'; calculate = 'Calculate';
    dataonly = 'DataOnly'; automatic = 'Automatic'; add = 'Add';
    defragment = 'Defragment'; indexes = 'Indexes'
}

function Fail {
    param([string]$Code, [string]$Message, [string]$Hint = '')
    $value = @{ ok = $false; code = $Code; error = $Message }
    if ($Hint) { $value.hint = $Hint }
    return $value
}

function Get-DeepMessage {
    param($ErrorRecord)
    $exception = $ErrorRecord.Exception
    while ($exception.InnerException -and $exception.InnerException.Message) {
        $exception = $exception.InnerException
    }
    return [string]$exception.Message
}

function Get-PackageRoots {
    $roots = New-Object System.Collections.ArrayList
    $registry = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages'
    if (Test-Path -LiteralPath $registry) {
        $keys = @(Get-ChildItem -LiteralPath $registry -ErrorAction SilentlyContinue |
            Where-Object { $_.PSChildName -like 'Microsoft.MicrosoftPowerBIDesktop_*' })
        foreach ($key in $keys) {
            try {
                $props = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop
                $root = [string]$props.PackageRootFolder
                if ($root -and (Test-Path -LiteralPath $root)) { [void]$roots.Add($root) }
            } catch { }
        }
    }
    return @($roots | Select-Object -Unique)
}

function Get-CandidateBinDirs {
    $dirs = New-Object System.Collections.ArrayList
    $procs = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessName -like 'PBIDesktop*' })
    foreach ($proc in $procs) {
        try {
            $exePath = [string]$proc.Path
            if ($exePath) { [void]$dirs.Add((Split-Path -LiteralPath $exePath -Parent)) }
        } catch { }
    }
    foreach ($root in @(Get-PackageRoots)) { [void]$dirs.Add((Join-Path $root 'bin')) }
    $standard = @()
    if ($env:ProgramFiles) { $standard += (Join-Path $env:ProgramFiles 'Microsoft Power BI Desktop\bin') }
    if (${env:ProgramFiles(x86)}) { $standard += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft Power BI Desktop\bin') }
    foreach ($dir in $standard) {
        if ($dir -and (Test-Path -LiteralPath $dir)) { [void]$dirs.Add($dir) }
    }
    return @($dirs | Select-Object -Unique)
}

function Find-FirstDll {
    param([string[]]$Names)
    foreach ($dir in @(Get-CandidateBinDirs)) {
        foreach ($name in $Names) {
            $candidate = Join-Path $dir $name
            if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
    }
    return $null
}

function Find-AdomdPath {
    return Find-FirstDll -Names @('Microsoft.PowerBI.AdomdClient.dll', 'Microsoft.AnalysisServices.AdomdClient.dll')
}

function Find-TabularPath {
    return Find-FirstDll -Names @('Microsoft.PowerBI.Tabular.dll', 'Microsoft.AnalysisServices.Server.Tabular.dll', 'Microsoft.AnalysisServices.Tabular.dll')
}

function Find-DesktopExe {
    $procs = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessName -like 'PBIDesktop*' })
    foreach ($proc in $procs) {
        try {
            if ($proc.Path -and (Test-Path -LiteralPath $proc.Path)) { return [string]$proc.Path }
        } catch { }
    }
    foreach ($root in @(Get-PackageRoots)) {
        $candidate = Join-Path $root 'bin\PBIDesktop.exe'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    $alias = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\PBIDesktopStore.exe'
    if (Test-Path -LiteralPath $alias) { return $alias }
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if ($base) {
            $candidate = Join-Path $base 'Microsoft Power BI Desktop\bin\PBIDesktop.exe'
            if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
    }
    return $null
}

function Get-RunningDesktop {
    $items = New-Object System.Collections.ArrayList
    $procs = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessName -like 'PBIDesktop*' })
    foreach ($proc in $procs) {
        $exePath = $null
        $started = $null
        try { $exePath = [string]$proc.Path } catch { }
        try { $started = $proc.StartTime.ToString('o') } catch { }
        [void]$items.Add(@{
            pid = [int]$proc.Id
            title = [string]$proc.MainWindowTitle
            path = $exePath
            startedAt = $started
        })
    }
    return @($items)
}

function Get-PortFromFile {
    param([string]$Path)
    try {
        $raw = [IO.File]::ReadAllText($Path)
        $raw = ($raw -replace "`0", '').Trim()
        if ($raw -match '(\d+)') {
            $port = [int]$Matches[1]
            if ($port -gt 0 -and $port -lt 65536) { return $port }
        }
    } catch { }
    return 0
}

function Initialize-Adomd {
    if ($script:AdomdAssembly) { return $script:AdomdAssembly }
    if (-not $script:AdomdPath) { throw 'Power BI ADOMD library was not found.' }
    $script:AdomdAssembly = [Reflection.Assembly]::LoadFrom($script:AdomdPath)
    return $script:AdomdAssembly
}

function Open-AdomdConnection {
    param([int]$Port)
    $assembly = Initialize-Adomd
    $type = $assembly.GetType('Microsoft.AnalysisServices.AdomdClient.AdomdConnection')
    if (-not $type) { throw 'ADOMD connection type was not found.' }
    $connection = [Activator]::CreateInstance($type, @("Data Source=localhost:$Port"))
    $connection.Open()
    return $connection
}

function Read-Catalog {
    param($Connection)
    $command = $Connection.CreateCommand()
    $reader = $null
    try {
        $command.CommandText = 'SELECT [CATALOG_NAME] FROM $SYSTEM.DBSCHEMA_CATALOGS'
        $reader = $command.ExecuteReader()
        if ($reader.Read()) { return [string]$reader.GetValue(0) }
        return $null
    } finally {
        if ($reader) { $reader.Close() }
        $command.Dispose()
    }
}

function Read-Dmv {
    param($Connection, [string]$Query)
    $command = $Connection.CreateCommand()
    $reader = $null
    $rows = New-Object System.Collections.ArrayList
    $columns = @()
    try {
        $command.CommandText = $Query
        $reader = $command.ExecuteReader()
        for ($i = 0; $i -lt $reader.FieldCount; $i++) { $columns += [string]$reader.GetName($i) }
        while ($reader.Read()) {
            $row = @{}
            for ($i = 0; $i -lt $reader.FieldCount; $i++) {
                $value = $reader.GetValue($i)
                if ($value -is [DBNull]) { $value = $null }
                $row[$columns[$i]] = $value
            }
            [void]$rows.Add($row)
        }
        return @{ columns = @($columns); rows = @($rows) }
    } finally {
        if ($reader) { $reader.Close() }
        $command.Dispose()
    }
}

function Get-LocalConnections {
    $found = New-Object System.Collections.ArrayList
    $seenPorts = @{}
    $candidates = New-Object System.Collections.ArrayList

    if ($script:AdomdPath) {
        try {
            $servers = @(Get-CimInstance Win32_Process -Filter "Name='msmdsrv.exe'" -ErrorAction SilentlyContinue)
            foreach ($server in $servers) {
                $dataDir = $null
                $commandLine = [string]$server.CommandLine
                if ($commandLine -match '-s\s+"([^"]+)"') { $dataDir = $Matches[1] }
                elseif ($commandLine -match '-s\s+([^\s]+)') { $dataDir = $Matches[1] }
                if (-not $dataDir) { continue }
                $portFile = Join-Path $dataDir 'msmdsrv.port.txt'
                if (-not (Test-Path -LiteralPath $portFile)) { continue }
                $port = Get-PortFromFile -Path $portFile
                if ($port -le 0) { continue }
                $started = $null
                try { $started = $server.CreationDate.ToString('o') } catch { }
                [void]$candidates.Add(@{
                    port = $port; pid = [int]$server.ProcessId; dataDir = $dataDir;
                    portFile = $portFile; startedAt = $started
                })
            }
        } catch { }

        if ($candidates.Count -eq 0) {
            $globs = @(
                (Join-Path $env:USERPROFILE 'Microsoft\Power BI Desktop Store App\AnalysisServicesWorkspaces\*\Data\msmdsrv.port.txt'),
                (Join-Path $env:LOCALAPPDATA 'Microsoft\Power BI Desktop\AnalysisServicesWorkspaces\*\Data\msmdsrv.port.txt'),
                (Join-Path $env:LOCALAPPDATA 'Packages\Microsoft.MicrosoftPowerBIDesktop_8wekyb3d8bbwe\LocalCache\Local\Microsoft\Power BI Desktop\AnalysisServicesWorkspaces\*\Data\msmdsrv.port.txt'),
                (Join-Path $env:LOCALAPPDATA 'Packages\Microsoft.MicrosoftPowerBIDesktop_8wekyb3d8bbwe\LocalCache\Local\Microsoft\Power BI Desktop Store App\AnalysisServicesWorkspaces\*\Data\msmdsrv.port.txt')
            )
            foreach ($glob in $globs) {
                try {
                    foreach ($file in @(Get-ChildItem -Path $glob -ErrorAction SilentlyContinue)) {
                        $port = Get-PortFromFile -Path $file.FullName
                        if ($port -le 0) { continue }
                        [void]$candidates.Add(@{
                            port = $port; pid = $null; dataDir = $file.DirectoryName;
                            portFile = $file.FullName; startedAt = $null
                        })
                    }
                } catch { }
            }
        }

        foreach ($candidate in @($candidates)) {
            if ($seenPorts.ContainsKey([string]$candidate.port)) { continue }
            $seenPorts[[string]$candidate.port] = $true
            $connection = $null
            try {
                $connection = Open-AdomdConnection -Port $candidate.port
                $catalog = Read-Catalog -Connection $connection
                if (-not $catalog) { continue }
                [void]$found.Add(@{
                    port = [int]$candidate.port
                    database = $catalog
                    pid = $candidate.pid
                    dataDir = $candidate.dataDir
                    portFile = $candidate.portFile
                    startedAt = $candidate.startedAt
                })
            } catch {
                # A stale port file or a model that is still starting is skipped.
            } finally {
                if ($connection) {
                    try { if ($connection.State -ne 'Closed') { $connection.Close() } } catch { }
                    try { $connection.Dispose() } catch { }
                }
            }
        }
    }
    return @($found)
}

function Select-LocalConnection {
    param([int]$Port = 0)
    $connections = @(Get-LocalConnections)
    if ($Port -gt 0) {
        $hit = @($connections | Where-Object { $_.port -eq $Port })
        if ($hit.Count -gt 0) { return $hit[0] }
        return Fail 'NO_LOCAL_MODEL' "No live Power BI Desktop model is listening on port $Port." 'Call pbi_status to see live local Power BI models, or omit port when only one is running.'
    }
    if ($connections.Count -eq 0) {
        return Fail 'NO_LOCAL_MODEL' 'No live Power BI Desktop model was found.' 'Open a report in Power BI Desktop (pbi_open) and try again.'
    }
    if ($connections.Count -gt 1) {
        $ports = @($connections | ForEach-Object { $_.port }) -join ', '
        return Fail 'MULTIPLE_LOCAL_MODELS' "Found $($connections.Count) live Power BI Desktop models." "Pass port to choose one of: $ports"
    }
    return $connections[0]
}

function Test-ConnectionResult {
    param($Value)
    return ($Value -is [hashtable] -and $Value.ContainsKey('ok') -and $Value.ok -eq $false)
}

function Get-RowValue {
    param($Row, [string]$Name, $Default = $null)
    if ($Row.ContainsKey($Name) -and $null -ne $Row[$Name]) { return $Row[$Name] }
    return $Default
}

function Action-Status {
    $script:AdomdPath = Find-AdomdPath
    $script:TabularPath = Find-TabularPath
    $exe = Find-DesktopExe
    $running = @(Get-RunningDesktop)
    $connections = @(Get-LocalConnections)
    $isStore = $false
    if ($exe -and ($exe -match 'WindowsApps')) { $isStore = $true }
    return @{
        ok = $true
        desktop = @{
            installed = [bool]$exe
            exe = $exe
            store = $isStore
            running = @($running)
        }
        connections = @($connections)
        libraries = @{
            adomd = $script:AdomdPath
            tabular = $script:TabularPath
        }
        capabilities = @{
            open = [bool]$exe
            model = [bool]$script:AdomdPath
            dax = [bool]$script:AdomdPath
            refresh = [bool]$script:TabularPath
            liveModels = [int]$connections.Count
        }
    }
}

function Action-Open {
    param($Request)
    $exe = Find-DesktopExe
    if (-not $exe) {
        return Fail 'DESKTOP_NOT_FOUND' 'Power BI Desktop is not installed or its executable could not be located.'
    }
    $path = [string]$Request.path
    if ($path -and -not (Test-Path -LiteralPath $path)) {
        return Fail 'FILE_NOT_FOUND' "File does not exist: $path"
    }
    $waitSeconds = 10
    if ($null -ne $Request.waitSeconds) {
        $waitSeconds = [int]$Request.waitSeconds
        if ($waitSeconds -lt 1) { $waitSeconds = 1 }
        if ($waitSeconds -gt 30) { $waitSeconds = 30 }
    }
    $before = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'PBIDesktop*' } | ForEach-Object { $_.Id })
    $beforePorts = @()
    if ($script:AdomdPath) { $beforePorts = @(Get-LocalConnections | ForEach-Object { [string]$_.port }) }

    $arguments = @()
    if ($path) { $arguments = @('"' + $path + '"') }
    $launchedAt = Get-Date
    $proc = $null
    try {
        if ($arguments.Count -gt 0) {
            $proc = Start-Process -FilePath $exe -ArgumentList $arguments -PassThru -ErrorAction Stop
        } else {
            $proc = Start-Process -FilePath $exe -PassThru -ErrorAction Stop
        }
    } catch {
        return Fail 'LAUNCH_FAILED' ("Could not start Power BI Desktop: " + (Get-DeepMessage $_))
    }

    $sw = [Diagnostics.Stopwatch]::StartNew()
    $newConnection = $null
    $deadline = (Get-Date).AddSeconds($waitSeconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 700
        if (-not $script:AdomdPath) { $script:AdomdPath = Find-AdomdPath }
        if (-not $script:AdomdPath) { continue }
        $now = @(Get-LocalConnections)
        $fresh = @($now | Where-Object { $beforePorts -notcontains [string]$_.port } |
            Sort-Object -Property @{ Expression = { if ($_.startedAt) { [string]$_.startedAt } else { '' } }; Descending = $true })
        if ($fresh.Count -gt 0) {
            $newConnection = $fresh[0]
            break
        }
    }
    $sw.Stop()
    $after = @(Get-RunningDesktop)
    $pidValue = $null
    if ($proc) {
        try { $pidValue = [int]$proc.Id } catch { }
    }
    $connectionsAfter = @(Get-LocalConnections)
    if (-not $newConnection) {
        $freshAfter = @($connectionsAfter | Where-Object { $beforePorts -notcontains [string]$_.port } |
            Sort-Object -Property @{ Expression = { if ($_.startedAt) { [string]$_.startedAt } else { '' } }; Descending = $true })
        if ($freshAfter.Count -gt 0) { $newConnection = $freshAfter[0] }
    }
    if (-not $newConnection) {
        return @{
            ok = $false
            code = 'MODEL_NOT_READY'
            error = "Power BI Desktop was started, but its local model was not ready within $waitSeconds seconds."
            hint = 'Do not launch the same file again. Wait a few seconds, then call pbi_status to check whether the model is ready; use the port it reports for pbi_model, pbi_dax, or pbi_refresh.'
            launched = $true
            exe = $exe
            path = $path
            pid = $pidValue
            elapsedMs = [int]$sw.ElapsedMilliseconds
            running = @($after)
            connections = @($connectionsAfter)
        }
    }
    return @{
        ok = $true
        launched = $true
        exe = $exe
        path = $path
        pid = $pidValue
        elapsedMs = [int]$sw.ElapsedMilliseconds
        connection = $newConnection
        running = @($after)
        connections = @($connectionsAfter)
    }
}

function Action-Model {
    param($Request)
    $port = 0
    if ($null -ne $Request.port) { $port = [int]$Request.port }
    $selected = Select-LocalConnection -Port $port
    if (Test-ConnectionResult $selected) { return $selected }
    $mode = 'summary'
    if ($Request.mode) { $mode = ([string]$Request.mode).ToLowerInvariant() }
    if (@('summary', 'table', 'measures', 'relationships') -notcontains $mode) {
        return Fail 'INVALID_ARGUMENT' "Unknown model mode '$mode'. Use summary, table, measures, or relationships."
    }
    $search = ''
    if ($Request.search) { $search = ([string]$Request.search).Trim() }

    $sw = [Diagnostics.Stopwatch]::StartNew()
    $connection = $null
    try {
        $connection = Open-AdomdConnection -Port $selected.port
        $tablesDmv = Read-Dmv -Connection $connection -Query 'SELECT * FROM $SYSTEM.TMSCHEMA_TABLES'
        $columnsDmv = Read-Dmv -Connection $connection -Query 'SELECT * FROM $SYSTEM.TMSCHEMA_COLUMNS'
        $measuresDmv = Read-Dmv -Connection $connection -Query 'SELECT * FROM $SYSTEM.TMSCHEMA_MEASURES'
        $relationshipsDmv = Read-Dmv -Connection $connection -Query 'SELECT * FROM $SYSTEM.TMSCHEMA_RELATIONSHIPS'

        $tableById = @{}
        $tables = New-Object System.Collections.ArrayList
        $columnsByTable = @{}
        $measuresByTable = @{}
        $columnById = @{}
        foreach ($row in $tablesDmv.rows) {
            $id = [string](Get-RowValue $row 'ID' '')
            $entry = @{
                id = $id
                name = [string](Get-RowValue $row 'Name' '')
                description = [string](Get-RowValue $row 'Description' '')
                hidden = [bool](Get-RowValue $row 'IsHidden' $false)
            }
            [void]$tables.Add($entry)
            $tableById[$id] = $entry
            $columnsByTable[$id] = New-Object System.Collections.ArrayList
            $measuresByTable[$id] = New-Object System.Collections.ArrayList
        }

        foreach ($row in $columnsDmv.rows) {
            $tableId = [string](Get-RowValue $row 'TableID' '')
            $columnId = [string](Get-RowValue $row 'ID' '')
            $name = [string](Get-RowValue $row 'ExplicitName' '')
            if (-not $name) { $name = [string](Get-RowValue $row 'InferredName' '') }
            $typeValue = Get-RowValue $row 'ExplicitDataType' (Get-RowValue $row 'InferredDataType' $null)
            $typeName = $null
            if ($null -ne $typeValue) {
                $lookup = $script:DataTypes[[int]$typeValue]
                if ($lookup) { $typeName = $lookup } else { $typeName = [string]$typeValue }
            }
            $column = @{
                id = $columnId
                name = $name
                dataType = $typeName
                hidden = [bool](Get-RowValue $row 'IsHidden' $false)
                isKey = [bool](Get-RowValue $row 'IsKey' $false)
                description = [string](Get-RowValue $row 'Description' '')
                formatString = [string](Get-RowValue $row 'FormatString' '')
                displayFolder = [string](Get-RowValue $row 'DisplayFolder' '')
                sourceColumn = [string](Get-RowValue $row 'SourceColumn' '')
            }
            if ($columnsByTable.ContainsKey($tableId)) { [void]$columnsByTable[$tableId].Add($column) }
            $columnById[$columnId] = @{
                id = $columnId
                name = $name
                tableId = $tableId
                tableName = $(if ($tableById.ContainsKey($tableId)) { $tableById[$tableId].name } else { '' })
            }
        }

        $allMeasures = New-Object System.Collections.ArrayList
        foreach ($row in $measuresDmv.rows) {
            $tableId = [string](Get-RowValue $row 'TableID' '')
            $measure = @{
                name = [string](Get-RowValue $row 'Name' '')
                dax = [string](Get-RowValue $row 'Expression' '')
                description = [string](Get-RowValue $row 'Description' '')
                formatString = [string](Get-RowValue $row 'FormatString' '')
                displayFolder = [string](Get-RowValue $row 'DisplayFolder' '')
                hidden = [bool](Get-RowValue $row 'IsHidden' $false)
            }
            if ($measuresByTable.ContainsKey($tableId)) { [void]$measuresByTable[$tableId].Add($measure) }
            $measure['table'] = $(if ($tableById.ContainsKey($tableId)) { $tableById[$tableId].name } else { '' })
            [void]$allMeasures.Add($measure)
        }

        $tableSummary = New-Object System.Collections.ArrayList
        foreach ($table in $tables) {
            [void]$tableSummary.Add(@{
                name = $table.name
                hidden = $table.hidden
                columnCount = [int]$columnsByTable[$table.id].Count
                measureCount = [int]$measuresByTable[$table.id].Count
            })
        }

        $base = @{
            ok = $true
            connection = @{
                port = [int]$selected.port
                database = $selected.database
                pid = $selected.pid
            }
            counts = @{
                tables = [int]$tables.Count
                visibleTables = [int](@($tables | Where-Object { -not $_.hidden }).Count)
                columns = [int]$columnsDmv.rows.Count
                visibleColumns = [int](@($columnsDmv.rows | Where-Object { -not [bool](Get-RowValue $_ 'IsHidden' $false) }).Count)
                measures = [int]$measuresDmv.rows.Count
                visibleMeasures = [int](@($measuresDmv.rows | Where-Object { -not [bool](Get-RowValue $_ 'IsHidden' $false) }).Count)
                relationships = [int]$relationshipsDmv.rows.Count
            }
        }

        if ($mode -eq 'summary') {
            $limit = 200
            $base.tables = @($tableSummary | Select-Object -First $limit)
            $base.truncated = ($tableSummary.Count -gt $limit)
        } elseif ($mode -eq 'table') {
            $tableName = ''
            if ($Request.table) { $tableName = ([string]$Request.table).Trim() }
            if (-not $tableName) {
                return Fail 'MISSING_ARGUMENT' 'mode=table requires the table argument.' 'Call pbi_model with mode=summary to list tables.'
            }
            $match = @($tables | Where-Object { $_.name -eq $tableName } | Select-Object -First 1)
            if ($match.Count -eq 0) {
                $match = @($tables | Where-Object { $_.name.ToLowerInvariant() -eq $tableName.ToLowerInvariant() } | Select-Object -First 1)
            }
            if ($match.Count -eq 0) {
                $names = @($tables | ForEach-Object { $_.name } | Select-Object -First 40) -join ', '
                return Fail 'TABLE_NOT_FOUND' "Table '$tableName' was not found." "Available tables: $names"
            }
            $table = $match[0]
            $colLimit = 300
            $measureLimit = 300
            $colItems = @($columnsByTable[$table.id] | Select-Object -First $colLimit)
            $measureItems = @($measuresByTable[$table.id] | Select-Object -First $measureLimit)
            $relationships = New-Object System.Collections.ArrayList
            foreach ($row in $relationshipsDmv.rows) {
                $fromId = [string](Get-RowValue $row 'FromTableID' '')
                $toId = [string](Get-RowValue $row 'ToTableID' '')
                if ($fromId -ne $table.id -and $toId -ne $table.id) { continue }
                $fromColId = [string](Get-RowValue $row 'FromColumnID' '')
                $toColId = [string](Get-RowValue $row 'ToColumnID' '')
                $crossValue = [int](Get-RowValue $row 'CrossFilteringBehavior' 0)
                $fromCard = [int](Get-RowValue $row 'FromCardinality' 0)
                $toCard = [int](Get-RowValue $row 'ToCardinality' 0)
                [void]$relationships.Add(@{
                    from = "$(if ($tableById.ContainsKey($fromId)) { $tableById[$fromId].name } else { $fromId })[$(if ($columnById.ContainsKey($fromColId)) { $columnById[$fromColId].name } else { $fromColId })]"
                    to = "$(if ($tableById.ContainsKey($toId)) { $tableById[$toId].name } else { $toId })[$(if ($columnById.ContainsKey($toColId)) { $columnById[$toColId].name } else { $toColId })]"
                    active = [bool](Get-RowValue $row 'IsActive' $false)
                    crossFilter = $(if ($script:CrossFilter.ContainsKey($crossValue)) { $script:CrossFilter[$crossValue] } else { [string]$crossValue })
                    fromCardinality = $(if ($script:Cardinality.ContainsKey($fromCard)) { $script:Cardinality[$fromCard] } else { [string]$fromCard })
                    toCardinality = $(if ($script:Cardinality.ContainsKey($toCard)) { $script:Cardinality[$toCard] } else { [string]$toCard })
                })
            }
            $base.mode = 'table'
            $base.table = @{
                name = $table.name
                description = $table.description
                hidden = $table.hidden
                columns = @($colItems)
                measures = @($measureItems)
                relationships = @($relationships)
                columnCount = [int]$columnsByTable[$table.id].Count
                measureCount = [int]$measuresByTable[$table.id].Count
                truncated = (($columnsByTable[$table.id].Count -gt $colLimit) -or ($measuresByTable[$table.id].Count -gt $measureLimit))
            }
        } elseif ($mode -eq 'measures') {
            $needle = $search.ToLowerInvariant()
            $filtered = @($allMeasures | Where-Object {
                (-not $needle) -or
                ($_.name.ToLowerInvariant().Contains($needle)) -or
                ($_.table.ToLowerInvariant().Contains($needle)) -or
                ($_.dax.ToLowerInvariant().Contains($needle)) -or
                ($_.description.ToLowerInvariant().Contains($needle))
            })
            $limit = 300
            $base.mode = 'measures'
            $base.total = [int]$filtered.Count
            $base.measures = @($filtered | Select-Object -First $limit)
            $base.truncated = ($filtered.Count -gt $limit)
            if ($search) { $base.search = $search }
        } else {
            $limit = 300
            $relationships = New-Object System.Collections.ArrayList
            foreach ($row in $relationshipsDmv.rows) {
                $fromId = [string](Get-RowValue $row 'FromTableID' '')
                $toId = [string](Get-RowValue $row 'ToTableID' '')
                $fromColId = [string](Get-RowValue $row 'FromColumnID' '')
                $toColId = [string](Get-RowValue $row 'ToColumnID' '')
                $fromName = if ($tableById.ContainsKey($fromId)) { $tableById[$fromId].name } else { $fromId }
                $toName = if ($tableById.ContainsKey($toId)) { $tableById[$toId].name } else { $toId }
                $fromColName = if ($columnById.ContainsKey($fromColId)) { $columnById[$fromColId].name } else { $fromColId }
                $toColName = if ($columnById.ContainsKey($toColId)) { $columnById[$toColId].name } else { $toColId }
                $crossValue = [int](Get-RowValue $row 'CrossFilteringBehavior' 0)
                $fromCard = [int](Get-RowValue $row 'FromCardinality' 0)
                $toCard = [int](Get-RowValue $row 'ToCardinality' 0)
                [void]$relationships.Add(@{
                    from = "${fromName}[$fromColName]"
                    to = "${toName}[$toColName]"
                    active = [bool](Get-RowValue $row 'IsActive' $false)
                    crossFilter = $(if ($script:CrossFilter.ContainsKey($crossValue)) { $script:CrossFilter[$crossValue] } else { [string]$crossValue })
                    fromCardinality = $(if ($script:Cardinality.ContainsKey($fromCard)) { $script:Cardinality[$fromCard] } else { [string]$fromCard })
                    toCardinality = $(if ($script:Cardinality.ContainsKey($toCard)) { $script:Cardinality[$toCard] } else { [string]$toCard })
                })
            }
            $base.mode = 'relationships'
            $base.total = [int]$relationships.Count
            $base.relationships = @($relationships | Select-Object -First $limit)
            $base.truncated = ($relationships.Count -gt $limit)
        }
        $sw.Stop()
        $base.elapsedMs = [int]$sw.ElapsedMilliseconds
        return $base
    } catch {
        return Fail 'MODEL_ERROR' (Get-DeepMessage $_) 'Make sure the report is still open in Power BI Desktop and its local engine is running.'
    } finally {
        if ($connection) {
            try { if ($connection.State -ne 'Closed') { $connection.Close() } } catch { }
            try { $connection.Dispose() } catch { }
        }
    }
}

function Test-DaxQuery {
    param([string]$Query)
    if (-not $Query) { return $false }
    $q = $Query.TrimStart()
    while ($true) {
        if ($q.StartsWith('//')) {
            $idx = $q.IndexOf("`n")
            if ($idx -lt 0) { return $false }
            $q = $q.Substring($idx + 1).TrimStart()
            continue
        }
        if ($q.StartsWith('--')) {
            $idx = $q.IndexOf("`n")
            if ($idx -lt 0) { return $false }
            $q = $q.Substring($idx + 1).TrimStart()
            continue
        }
        if ($q.StartsWith('/*')) {
            $idx = $q.IndexOf('*/')
            if ($idx -lt 0) { return $false }
            $q = $q.Substring($idx + 2).TrimStart()
            continue
        }
        break
    }
    return ($q -match '^(?i)(EVALUATE|DEFINE)\b')
}

function Action-Dax {
    param($Request)
    $query = [string]$Request.query
    if (-not (Test-DaxQuery -Query $query)) {
        return Fail 'INVALID_QUERY' 'Only read-only DAX calculation queries starting with EVALUATE or DEFINE are accepted.'
    }
    $maxRows = 100
    if ($null -ne $Request.maxRows) { $maxRows = [int]$Request.maxRows }
    if ($maxRows -lt 1) { $maxRows = 1 }
    if ($maxRows -gt 500) { $maxRows = 500 }
    $port = 0
    if ($null -ne $Request.port) { $port = [int]$Request.port }
    $selected = Select-LocalConnection -Port $port
    if (Test-ConnectionResult $selected) { return $selected }

    $sw = [Diagnostics.Stopwatch]::StartNew()
    $connection = $null
    try {
        $connection = Open-AdomdConnection -Port $selected.port
        $command = $connection.CreateCommand()
        $command.CommandText = $query
        $reader = $null
        try {
            $reader = $command.ExecuteReader()
            $columns = @()
            for ($i = 0; $i -lt $reader.FieldCount; $i++) { $columns += [string]$reader.GetName($i) }
            $rows = New-Object System.Collections.ArrayList
            $truncated = $false
            while ($reader.Read()) {
                if ($rows.Count -ge $maxRows) { $truncated = $true; break }
                $row = New-Object System.Collections.ArrayList
                for ($i = 0; $i -lt $reader.FieldCount; $i++) {
                    $value = $reader.GetValue($i)
                    if ($value -is [DBNull]) { $value = $null }
                    elseif ($value -is [byte[]]) { $value = [Convert]::ToBase64String($value) }
                    elseif ($value -is [DateTime]) { $value = $value.ToString("yyyy-MM-dd'T'HH:mm:ss.FFFFFFF") }
                    elseif ($value -is [TimeSpan]) { $value = $value.ToString() }
                    [void]$row.Add($value)
                }
                [void]$rows.Add(@($row))
            }
            $sw.Stop()
            return @{
                ok = $true
                connection = @{ port = [int]$selected.port; database = $selected.database; pid = $selected.pid }
                columns = @($columns)
                rows = @($rows)
                rowCount = [int]$rows.Count
                truncated = [bool]$truncated
                elapsedMs = [int]$sw.ElapsedMilliseconds
            }
        } finally {
            if ($reader) { $reader.Close() }
            $command.Dispose()
        }
    } catch {
        return Fail 'DAX_ERROR' (Get-DeepMessage $_) 'Check table, column, and measure names with pbi_model, then correct the DAX query.'
    } finally {
        if ($connection) {
            try { if ($connection.State -ne 'Closed') { $connection.Close() } } catch { }
            try { $connection.Dispose() } catch { }
        }
    }
}

function Action-Refresh {
    param($Request)
    $port = 0
    if ($null -ne $Request.port) { $port = [int]$Request.port }
    $selected = Select-LocalConnection -Port $port
    if (Test-ConnectionResult $selected) { return $selected }
    $requestedType = 'full'
    if ($Request.refreshType) { $requestedType = ([string]$Request.refreshType).ToLowerInvariant() }
    if (-not $script:RefreshTypes.ContainsKey($requestedType)) {
        $allowed = @($script:RefreshTypes.Keys | Sort-Object) -join ', '
        return Fail 'INVALID_ARGUMENT' "Unknown refreshType '$requestedType'." "Use one of: $allowed"
    }
    $tableName = ''
    if ($Request.table) { $tableName = ([string]$Request.table).Trim() }
    if (-not $script:TabularPath) { $script:TabularPath = Find-TabularPath }
    if (-not $script:TabularPath) {
        return Fail 'TABULAR_LIBRARY_NOT_FOUND' 'The Power BI tabular model library was not found.' 'Make sure Power BI Desktop is installed.'
    }
    $server = $null
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        $script:TabularAssembly = [Reflection.Assembly]::LoadFrom($script:TabularPath)
        $serverType = $script:TabularAssembly.GetType('Microsoft.AnalysisServices.Tabular.Server')
        if (-not $serverType) { throw 'Tabular Server type was not found.' }
        $server = [Activator]::CreateInstance($serverType)
        $server.Connect("Data Source=localhost:$($selected.port)")
        if ($server.Databases.Count -lt 1) { throw 'The local Power BI model contains no database.' }
        $database = $null
        for ($i = 0; $i -lt $server.Databases.Count; $i++) {
            $candidate = $server.Databases[$i]
            if (-not $database) { $database = $candidate }
            if ($selected.database -and $candidate.Name -eq $selected.database) { $database = $candidate; break }
        }
        $refreshEnum = $script:TabularAssembly.GetType('Microsoft.AnalysisServices.Tabular.RefreshType')
        $enumValue = [Enum]::Parse($refreshEnum, $script:RefreshTypes[$requestedType], $true)
        $targetLabel = 'model'
        $target = $database.Model
        if ($tableName) {
            $tableMatch = $null
            foreach ($table in $database.Model.Tables) {
                if ($table.Name -eq $tableName) { $tableMatch = $table; break }
            }
            if (-not $tableMatch) {
                foreach ($table in $database.Model.Tables) {
                    if ($table.Name.ToLowerInvariant() -eq $tableName.ToLowerInvariant()) { $tableMatch = $table; break }
                }
            }
            if (-not $tableMatch) {
                $names = @($database.Model.Tables | ForEach-Object { $_.Name } | Select-Object -First 40) -join ', '
                return Fail 'TABLE_NOT_FOUND' "Table '$tableName' was not found." "Available tables: $names"
            }
            $target = $tableMatch
            $targetLabel = $tableMatch.Name
        }
        $target.RequestRefresh($enumValue)
        $null = $database.Model.SaveChanges()
        $sw.Stop()
        return @{
            ok = $true
            scope = 'local'
            connection = @{ port = [int]$selected.port; database = $selected.database; pid = $selected.pid }
            target = $targetLabel
            refreshType = $requestedType
            elapsedMs = [int]$sw.ElapsedMilliseconds
            persisted = $false
            saveHint = 'The refresh updated the model in Power BI Desktop memory only. Save the report in Power BI Desktop (Ctrl+S) to persist the refreshed data and any unsaved edits.'
        }
    } catch {
        return Fail 'REFRESH_FAILED' (Get-DeepMessage $_) 'Refresh can fail on unsupported data sources or expired/missing data source credentials. Open Power BI Desktop and check the data source settings, then retry.'
    } finally {
        if ($server) {
            try { $server.Disconnect() } catch { }
        }
    }
}

$exitCode = 0
$response = $null
try {
    $rawRequest = [IO.File]::ReadAllText($RequestFile, [Text.Encoding]::UTF8)
    $request = $rawRequest | ConvertFrom-Json
    $action = ([string]$request.action).ToLowerInvariant()
    $script:AdomdPath = Find-AdomdPath
    $script:TabularPath = Find-TabularPath
    switch ($action) {
        'status' { $response = Action-Status }
        'open' { $response = Action-Open -Request $request }
        'model' { $response = Action-Model -Request $request }
        'dax' { $response = Action-Dax -Request $request }
        'refresh' { $response = Action-Refresh -Request $request }
        default { $response = Fail 'UNKNOWN_ACTION' "Unknown action '$action'." }
    }
} catch {
    $response = Fail 'LOCAL_BRIDGE_ERROR' (Get-DeepMessage $_) 'The local bridge failed before completing the operation. Run pbi_status to inspect the Power BI Desktop environment.'
}

if ($response -is [hashtable] -and $response.ContainsKey('ok') -and $response.ok -eq $false) { $exitCode = 1 }
if ($null -eq $response) { $response = Fail 'EMPTY_RESPONSE' 'The local bridge returned no result.'; $exitCode = 1 }

$json = $response | ConvertTo-Json -Depth 12 -Compress
[Console]::Out.WriteLine($json)
exit $exitCode
