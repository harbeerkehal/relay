param(
    [string]$ProbeUrl = 'https://httpbingo.org/delay/10'
)

$ErrorActionPreference = 'Stop'
$projectName = 'relay-failover-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$repo = Split-Path -Parent $PSScriptRoot
$previousEnv = @{
    RELAY_PORT = $env:RELAY_PORT
    RELAY_DEMO = $env:RELAY_DEMO
    RELAY_DB_PASSWORD = $env:RELAY_DB_PASSWORD
}
$env:RELAY_DEMO = '0'
$env:RELAY_DB_PASSWORD = 'relay-local'

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker exited with status $LASTEXITCODE." }
}

function Invoke-Database([string]$Sql) {
    $reply = Invoke-Docker compose -p $projectName exec -T db psql -X -qAt -v ON_ERROR_STOP=1 -U relay -d relay -c $Sql
    return ([string]::Join([Environment]::NewLine, @($reply))).Trim()
}

function Invoke-Redis {
    Invoke-Docker compose -p $projectName exec -T redis redis-cli --raw @args
}

function Wait-ForValue([scriptblock]$Read, [int]$Seconds, [string]$Failure) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        $value = & $Read
        if ($value) { return $value }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    throw $Failure
}

$socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$socket.Start()
try { $env:RELAY_PORT = [string]$socket.LocalEndpoint.Port }
finally { $socket.Stop() }
$origin = "http://127.0.0.1:$($env:RELAY_PORT)"
$headers = @{ 'X-Relay-Client' = 'dashboard' }

Push-Location -LiteralPath $repo
try {
    Invoke-Docker compose -p $projectName up -d --no-build --wait --wait-timeout 90 --scale worker=2
    $workers = @(Invoke-Docker compose -p $projectName ps --format '{{.Name}}' worker | Sort-Object)
    if ($workers.Count -ne 2) { throw "Expected two test workers, found $($workers.Count)." }
    $owner, $survivor = $workers
    Invoke-Docker stop --time 1 $survivor | Out-Null
    Invoke-Docker update --restart=no $owner | Out-Null

    # Relay records an alert for this destination, but its public-address
    # guard rejects loopback before making an HTTP request.
    $settings = @{ url = 'https://127.0.0.1/' } | ConvertTo-Json -Compress
    Invoke-RestMethod -Uri "$origin/api/alerts" -Method Put -Headers $headers -ContentType 'application/json' -Body $settings | Out-Null
    $target = [UriBuilder]::new($ProbeUrl)
    $target.Query = "relay_failover=$projectName"
    $monitor = @{
        name = 'Failover verification'; url = $target.Uri.AbsoluteUri
        interval = 900; expected = 201; failure_threshold = 1
    } | ConvertTo-Json -Compress
    $monitorId = [long](Invoke-RestMethod -Uri "$origin/api/monitors" -Method Post -Headers $headers -ContentType 'application/json' -Body $monitor).id

    $jobId = [long](Wait-ForValue {
        Invoke-Database "SELECT id FROM check_jobs WHERE monitor_id=$monitorId AND generation=1;"
    } 12 'The first worker did not acquire the check.')
    $pending = @(Invoke-Redis XPENDING relay:checks check-workers - + 5)
    if ($pending.Count -lt 4 -or $pending[3] -ne '1') {
        throw 'Redis did not show one attempt in progress before stopping the worker.'
    }
    Start-Sleep -Milliseconds 500
    Invoke-Docker kill --signal KILL $owner | Out-Null
    $before = Invoke-Database "SELECT count(*) FROM checks WHERE monitor_id=$monitorId;"
    if ($before -ne '0') {
        throw 'The first worker finished before it was killed. Use a slower probe URL and repeat.'
    }
    Write-Output "First worker claimed job $jobId and was killed before saving a result."

    Invoke-Docker start $survivor | Out-Null
    $completed = [string](Wait-ForValue {
        $log = Invoke-Docker compose -p $projectName logs --no-color worker
        $log | Where-Object {
            $_ -match 'worker-2s+|' -and $_ -match "Check completed job=$jobId monitor=$monitorId passed=false"
        } | Select-Object -Last 1
    } 65 'The remaining worker did not complete the original job.')
    Write-Output $completed.Trim()

    # Replay the same job ID to exercise deduplication after the commit.
    Invoke-Redis XADD relay:checks '*' job_id $jobId | Out-Null
    Wait-ForValue {
        if ((Invoke-Redis XLEN relay:checks) -eq '0') { return 'Replay acknowledged.' }
    } 12 'The replay was not acknowledged.' | Write-Output

    $counts = Invoke-Database @"
SELECT
    (SELECT count(*) FROM checks WHERE monitor_id=$monitorId),
    (SELECT count(*) FROM incidents WHERE monitor_id=$monitorId),
    (SELECT count(*) FROM webhook_deliveries d JOIN incidents i ON i.id=d.incident_id WHERE i.monitor_id=$monitorId AND d.event='monitor.down'),
    (SELECT count(*) FROM check_jobs WHERE id=$jobId);
"@
    if ($counts -ne '1|1|1|0') { throw "Unexpected counts (checks|incidents|outage alerts|remaining jobs): $counts" }
    Write-Output 'Verified: one check, one incident, one outage alert, no remaining job.'
} finally {
    try { Invoke-Docker compose -p $projectName down --volumes }
    finally {
        Pop-Location
        foreach ($key in $previousEnv.Keys) {
            [Environment]::SetEnvironmentVariable($key, $previousEnv[$key], 'Process')
        }
    }
}
