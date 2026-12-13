#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$job = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'job.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$folder = Join-Path $job.data 'updates\desktop'
$statusPath = Join-Path $folder 'status.json'
$resultPath = if ($job.resultPath) { [string]$job.resultPath } else { $null }
$artifact = [string]$job.artifact
$mode = if ($job.mode) { [string]$job.mode } else { 'nsis' }
$installKey = 'HKCU:\Software\033e3166-a620-51ab-9617-2d7fd9838c85'
$lock = Join-Path $folder 'install.lock'
$log = Join-Path $folder 'installer.log'

function Read-UpdateStatus {
    if (-not (Test-Path -LiteralPath $statusPath -PathType Leaf)) { return $null }
    Get-Content -LiteralPath $statusPath -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Test-UpdateOwnership($status) {
    $null -ne $status -and $status.pid -eq $PID -and $status.phase -eq 'restarting' -and $status.latestVersion -ceq $job.version
}

function Write-Log([string]$message) {
    ("{0:O} {1}" -f [DateTimeOffset]::Now, $message) | Add-Content -LiteralPath $log -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Write-JsonAtomic([string]$targetPath, $payload) {
    $json = $payload | ConvertTo-Json -Depth 6 -Compress
    $temporary = "$targetPath.$PID.tmp"
    $backup = "$targetPath.$PID.old"
    $lastError = $null
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        try {
            $parentDir = [IO.Path]::GetDirectoryName($targetPath)
            if ($parentDir -and -not (Test-Path -LiteralPath $parentDir -PathType Container)) {
                New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
            }
            [IO.File]::WriteAllText($temporary, $json, [Text.UTF8Encoding]::new($false))
            if (Test-Path -LiteralPath $targetPath -PathType Leaf) {
                [IO.File]::Replace($temporary, $targetPath, $backup)
            } else {
                [IO.File]::Move($temporary, $targetPath)
            }
            return
        } catch {
            $lastError = $_
            Start-Sleep -Milliseconds 250
        } finally {
            Remove-Item -LiteralPath $temporary,$backup -Force -ErrorAction SilentlyContinue
        }
    }
    throw $lastError
}

function Write-UpdateStatus($status, [bool]$succeeded, [string]$failure) {
    $status.checkedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($succeeded) {
        $status.phase = 'updated'
        $status.currentVersion = $job.version
        $status.error = $null
    } else {
        $status.phase = 'failed'
        $status.error = $failure
    }
    Write-JsonAtomic $statusPath $status
    if ($resultPath) {
        Write-JsonAtomic $resultPath ([pscustomobject]@{
            version = $job.version
            succeeded = $succeeded
            error = if ($succeeded) { $null } else { $failure }
            checkedAt = $status.checkedAt
        })
    }
}

function Resolve-CanonicalPath([string]$targetPath) {
    $full = [IO.Path]::GetFullPath($targetPath)
    for ($hop = 0; $hop -lt 16; $hop++) {
        $root = [IO.Path]::GetPathRoot($full)
        $rest = $full.Substring($root.Length)
        $parts = @($rest.Split([char[]]@('\', '/'), [StringSplitOptions]::RemoveEmptyEntries))
        $acc = $root
        $rewritten = $false
        for ($i = 0; $i -lt $parts.Length; $i++) {
            $segment = $parts[$i]
            $candidate = Join-Path $acc $segment
            if (-not (Test-Path -LiteralPath $candidate)) {
                for ($j = $i; $j -lt $parts.Length; $j++) { $acc = Join-Path $acc $parts[$j] }
                break
            }
            $item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
            if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $item.Target) {
                $linkTarget = if ($item.Target -is [Array]) { [string]$item.Target[0] } else { [string]$item.Target }
                if ($linkTarget -notmatch '^(\\\\\?\\|\\\?\?\\)Volume\{') {
                    $linkTarget = $linkTarget -replace '^(\\\\\?\\|\\\?\?\\)UNC\\', '\\'
                    $linkTarget = $linkTarget -replace '^(\\\\\?\\|\\\?\?\\)', ''
                    if ($linkTarget -match '^[\\/](?![\\/])') {
                        $driveRoot = [IO.Path]::GetPathRoot($candidate)
                        $linkTarget = Join-Path $driveRoot $linkTarget.TrimStart('\', '/')
                    } elseif (-not [IO.Path]::IsPathRooted($linkTarget)) {
                        $linkTarget = Join-Path $acc $linkTarget
                    }
                    $tail = if ($i + 1 -lt $parts.Length) { [string]::Join([IO.Path]::DirectorySeparatorChar, $parts[($i + 1)..($parts.Length - 1)]) } else { '' }
                    $full = [IO.Path]::GetFullPath($(if ($tail) { Join-Path $linkTarget $tail } else { $linkTarget }))
                    $rewritten = $true
                    break
                }
            }
            if ($segment -match '~[0-9]') {
                try {
                    $matches = @([IO.DirectoryInfo]::new($acc).GetFileSystemInfos($segment))
                    if ($matches.Count -eq 1) { $candidate = $matches[0].FullName }
                } catch { }
            }
            $acc = $candidate
        }
        if (-not $rewritten) {
            $full = $acc
            break
        }
    }
    $root = [IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) { $full = $full.TrimEnd('\', '/') }
    $full
}

function Resolve-CanonicalLeafPath([string]$targetPath) {
    $full = [IO.Path]::GetFullPath($targetPath)
    $parent = [IO.Path]::GetDirectoryName($full)
    if (-not $parent) { return $full }
    $leaf = [IO.Path]::GetFileName($full)
    if (-not $leaf) { return Resolve-CanonicalPath $full }
    Join-Path (Resolve-CanonicalPath $parent) $leaf
}

function Get-ExpectedArtifact {
    $stageRoot = Resolve-CanonicalPath (Join-Path $folder 'installer')
    $stagePrefix = $stageRoot.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $full = Resolve-CanonicalLeafPath $artifact
    if (-not $full.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The staged Windows installer path is invalid.'
    }
    $file = Get-Item -LiteralPath $full
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $file.Length -ne $job.size -or (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash -ne $job.sha256) {
        throw 'The downloaded Papilot installer size or SHA-256 does not match the release.'
    }
    $full
}

function Get-InstalledVersion {
    $location = (Get-ItemProperty -LiteralPath $installKey -ErrorAction SilentlyContinue).InstallLocation
    if ($location -notmatch '^[A-Za-z]:\\' -or $location -match '["\r\n]') {
        throw 'The Papilot installation folder changed before the installer could run.'
    }
    $canonicalLocation = Resolve-CanonicalPath $location
    $canonicalExec = Resolve-CanonicalLeafPath ([string]$job.executable)
    if ((Join-Path $canonicalLocation 'Papilot.exe') -ine $canonicalExec) {
        throw 'The Papilot installation folder changed before the installer could run.'
    }
    $executable = Get-Item -LiteralPath $job.executable
    if ($executable.PSIsContainer -or ($executable.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The registered Papilot executable is invalid.'
    }
    $serverPkg = Join-Path $canonicalLocation 'resources\server\package.json'
    if (Test-Path -LiteralPath $serverPkg -PathType Leaf) {
        try {
            $parsed = Get-Content -LiteralPath $serverPkg -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($parsed.version) { return [string]$parsed.version }
        } catch { }
    }
    $version = [version]$executable.VersionInfo.FileVersion
    "$($version.Major).$($version.Minor).$($version.Build)"
}

function Wait-MatchingProcessesExit([string]$targetExecutable, [int]$timeoutMs = 15000) {
    $expected = Resolve-CanonicalPath $targetExecutable
    $procName = [IO.Path]::GetFileNameWithoutExtension($expected)
    if (-not $procName) { return $true }
    $escapedProcName = [Management.Automation.WildcardPattern]::Escape($procName)
    $deadline = [DateTimeOffset]::UtcNow.AddMilliseconds($timeoutMs)
    while ($true) {
        $running = @(Get-Process -Name $escapedProcName -ErrorAction SilentlyContinue | Where-Object {
            try {
                $_.Path -and (Resolve-CanonicalPath $_.Path) -ieq $expected
            } catch {
                $false
            }
        })
        if ($running.Count -eq 0) { return $true }
        if ([DateTimeOffset]::UtcNow -ge $deadline) { return $false }
        Start-Sleep -Milliseconds 300
    }
}

$parentExited = $false
$locked = $false
$succeeded = $false
$failure = $null
$mutex = $null
$statusWritten = $false

try {
    # Distinguish a reused PID from the desktop process that launched us.
    $parentExe = if ($job.parentExecutable) { [string]$job.parentExecutable } else { [string]$job.executable }
    $parent = Get-Process -Id $job.parent -ErrorAction SilentlyContinue
    if ($parent -and (-not $parent.Path -or (Resolve-CanonicalPath $parent.Path) -ieq (Resolve-CanonicalPath $parentExe)) -and -not $parent.WaitForExit(60000)) {
        throw 'Papilot did not close before the installer could run. Close it and retry the update.'
    }
    $parentExited = $true
    $status = Read-UpdateStatus
    if (-not (Test-UpdateOwnership $status)) {
        throw 'Papilot did not confirm the installer handoff.'
    }

    # Serialize Windows installer handoffs in this session.
    $mutex = [Threading.Mutex]::new($false, 'Local\Papilot.WindowsInstallerUpdate')
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another Papilot installer update is in progress.' }

    # Wait briefly for Electron child processes (GPU/renderer/utility) of this
    # executable — and in portable mode the outer wrapper stub — to finish exiting.
    if (-not (Wait-MatchingProcessesExit $parentExe 15000)) {
        throw 'Papilot was reopened before the installer could run. Close it and retry the update.'
    }
    if ((Resolve-CanonicalPath ([string]$job.executable)) -ine (Resolve-CanonicalPath $parentExe) -and -not (Wait-MatchingProcessesExit $job.executable 15000)) {
        throw 'Papilot was reopened before the installer could run. Close it and retry the update.'
    }

    $verifiedArtifact = Get-ExpectedArtifact

    if ($mode -eq 'portable') {
        $targetExe = Resolve-CanonicalLeafPath ([string]$job.executable)
        $currentItem = Get-Item -LiteralPath $targetExe
        if ($currentItem.PSIsContainer -or ($currentItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The portable Papilot executable is invalid.'
        }
        $stagedExe = "$targetExe.papilot-new"
        $backupExe = "$targetExe.papilot-backup"
        $swapped = $false
        Write-Log "Replacing portable Papilot with $($job.version)."
        try {
            Remove-Item -LiteralPath $stagedExe,$backupExe -Force -ErrorAction SilentlyContinue
            # Stage onto the target volume before touching the active executable so cross-volume
            # copy failures never leave the user without a working portable binary.
            [IO.File]::Copy($verifiedArtifact, $stagedExe, $true)
            [IO.File]::Move($targetExe, $backupExe)
            try {
                [IO.File]::Move($stagedExe, $targetExe)
                $swapped = $true
            } catch {
                if (Test-Path -LiteralPath $backupExe -PathType Leaf) {
                    Remove-Item -LiteralPath $targetExe -Force -ErrorAction SilentlyContinue
                    [IO.File]::Move($backupExe, $targetExe)
                }
                throw
            }
        } finally {
            Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
            if ($swapped) { Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue }
        }
        $succeeded = $true
        Write-Log "Replaced portable Papilot with $($job.version)."
    } else {
        $installed = Get-InstalledVersion
        if ($installed -cne $job.version) {
            Write-Log "Installing Papilot $($job.version)."
            # An in-place NSIS upgrade can take several minutes. Do not terminate
            # the installer during file replacement.
            $process = Start-Process -FilePath $verifiedArtifact -ArgumentList '/S /currentuser' -PassThru -Wait -WindowStyle Hidden
            if ($process.ExitCode -ne 0) { throw "The Papilot installer exited with code $($process.ExitCode)." }
        }
        $after = Get-InstalledVersion
        $baseTarget = ($job.version -replace '-dev\.[a-f0-9]{40}$', '')
        $expectedPrefix = if ($job.expectedVersionPrefix) { [string]$job.expectedVersionPrefix } else { '' }
        $matchesPrefix = $expectedPrefix -and $after.StartsWith($expectedPrefix, [System.StringComparison]::Ordinal)
        if ($after -cne $job.version -and $after -cne $baseTarget -and -not $matchesPrefix) {
            throw "The installed Papilot executable did not report version $($job.version)."
        }
        $succeeded = $true
        Write-Log "Verified Papilot $($job.version)."
    }
} catch {
    $failure = $_.Exception.Message
    Write-Log $failure
} finally {
    try {
        $status = Read-UpdateStatus
        if (Test-UpdateOwnership $status) {
            try {
                Write-UpdateStatus $status $succeeded $failure
                $statusWritten = $true
            } finally {
                Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
                Remove-Item -LiteralPath $artifact -Force -ErrorAction SilentlyContinue
                if ($parentExited -and $statusWritten -and (Test-Path -LiteralPath $job.executable -PathType Leaf)) {
                    [Environment]::SetEnvironmentVariable('PSModulePath', $job.psModulePath)
                    Start-Process -FilePath $job.executable -WorkingDirectory ([IO.Path]::GetDirectoryName($job.executable))
                }
            }
        }
    } catch { Write-Log $_.Exception.Message }
    finally {
        if ($locked) { $mutex.ReleaseMutex() }
        if ($mutex) { $mutex.Dispose() }
        Set-Location -LiteralPath $folder
        Remove-Item -LiteralPath (Join-Path $PSScriptRoot 'job.json'),$PSCommandPath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $PSScriptRoot -Force -ErrorAction SilentlyContinue
    }
}
