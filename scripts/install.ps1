# Cerebriline standalone installer (Windows): the CLI, its hub and the hub
# service host; no VS Code needed. Run locally, or over ssh:
#
#   irm https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.ps1 | iex
#   ssh host "powershell -NoProfile -Command \"& ([scriptblock]::Create((irm https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.ps1))) -Service\""
#
# -Version V      a release (default: the latest)
# -Archive PATH   install this cerebriline-cli-win32-<arch>.tar.gz instead of downloading
# -Sha256 HEX     the archive's expected SHA-256 (with -Archive)
# -Prefix DIR     where versions live (default: %LOCALAPPDATA%\Programs\Cerebriline)
# -Service        run the hub as a Windows service (asks once for administrator rights)
# -Auto           with -Service: start at boot
# -Cwd DIR        with -Service: the hub's working folder
# -NoPath         leave the user PATH alone
param(
	[string]$Version = '',
	[string]$Archive = '',
	[string]$Sha256 = '',
	[string]$Prefix = (Join-Path $env:LOCALAPPDATA 'Programs\Cerebriline'),
	[switch]$Service,
	[switch]$Auto,
	[string]$Cwd = '',
	[switch]$NoPath
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Repo = 'mann1x/cline'

function Say($text) { Write-Host "install: $text" }

$arch = switch ($env:PROCESSOR_ARCHITECTURE) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw "install: no build for $env:PROCESSOR_ARCHITECTURE" } }
$asset = "cerebriline-cli-win32-$arch.tar.gz"
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $tar)) { throw 'install: needs Windows 10 1803 or later (tar.exe)' }

$work = Join-Path ([IO.Path]::GetTempPath()) ("cerebriline-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $work | Out-Null
try {
	$file = Join-Path $work $asset
	if ($Archive) {
		if (-not (Test-Path $Archive)) { throw "install: $Archive does not exist" }
		Copy-Item $Archive $file
		if ($Sha256 -and ((Get-FileHash $file -Algorithm SHA256).Hash -ne $Sha256.ToUpper())) { throw "install: $Archive does not match the given SHA-256" }
	} else {
		$base = if ($Version) { "https://github.com/$Repo/releases/download/v$($Version.TrimStart('v'))" } else { "https://github.com/$Repo/releases/latest/download" }
		Say "downloading $asset..."
		$sums = (Invoke-WebRequest -UseBasicParsing "$base/cerebriline-cli-SHA256SUMS.txt").Content
		if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
		$line = ($sums -split "`r?`n") | Where-Object { $_ -match ("\s\*?" + [regex]::Escape($asset) + '$') } | Select-Object -First 1
		if (-not $line) { throw "install: the release has no CLI for win32-$arch" }
		$expected = ($line -split '\s+')[0].ToUpper()
		Invoke-WebRequest -UseBasicParsing "$base/$asset" -OutFile $file
		if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $expected) { throw "install: $asset does not match the release's SHA-256; nothing installed" }
	}

	$pkg = Join-Path $work 'pkg'
	New-Item -ItemType Directory -Force $pkg | Out-Null
	& $tar -xzf $file -C $pkg
	if ($LASTEXITCODE -ne 0) { throw "install: unpacking $asset failed" }
	$exe = Join-Path $pkg 'bin\cline.exe'
	if (-not (Test-Path $exe)) { throw "install: $asset holds no bin\cline.exe; nothing installed" }
	$installed = ((& $exe --version 2>$null) | Select-Object -First 1) -replace '[^0-9A-Za-z.+-]', ''
	if (-not $installed) { $installed = if ($Version) { $Version } else { 'unknown' } }

	New-Item -ItemType Directory -Force $Prefix | Out-Null
	$target = Join-Path $Prefix $installed
	if (Test-Path $target) {
		# A running cline.exe cannot be deleted, but it can be renamed aside.
		$aside = "$target.old-" + (Get-Date -Format 'yyyyMMddHHmmss')
		Rename-Item $target $aside
		Remove-Item -Recurse -Force $aside -ErrorAction SilentlyContinue
	}
	Move-Item $pkg $target
	$current = Join-Path $Prefix 'current'
	if (Test-Path $current) { (Get-Item $current).Delete() }
	New-Item -ItemType Junction -Path $current -Target $target | Out-Null
	Say "installed cline $installed in $target"

	$binDir = Join-Path $current 'bin'
	$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
	if (-not $NoPath -and -not (($userPath -split ';') -contains $binDir)) {
		[Environment]::SetEnvironmentVariable('Path', (($userPath.TrimEnd(';'), $binDir) -join ';').TrimStart(';'), 'User')
		Say "added $binDir to your PATH (new terminals see it)"
	}
	$env:Path = "$binDir;$env:Path"

	if ($Service) {
		$svcArgs = @('hub', 'service', 'install')
		if ($Auto) { $svcArgs += '--auto' }
		if ($Cwd) { $svcArgs += @('--cwd', $Cwd) }
		& (Join-Path $binDir 'cline.exe') @svcArgs
		if ($LASTEXITCODE -ne 0) { throw "install: installing the hub service failed (exit $LASTEXITCODE)" }
	}
} finally {
	Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
