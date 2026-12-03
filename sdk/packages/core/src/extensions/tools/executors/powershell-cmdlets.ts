/**
 * A cmdlet the model made up (`Extract-Content`, `Where-Name`,
 * `Get-CimProcess`: pandorum's census, ol-206) fails with "The term 'X' is
 * not recognized". The model knows the real one; naming the nearest few turns
 * recall into a pick, with no extra turn and no extra process.
 */

/** Cmdlets of the modules every Windows PowerShell has (5.1 and 7). */
const CMDLETS =
	`Add-Content Clear-Content Get-Content Set-Content Get-ChildItem Get-Item Set-Item New-Item Remove-Item
Copy-Item Move-Item Rename-Item Get-ItemProperty Set-ItemProperty Test-Path Resolve-Path Split-Path Join-Path Convert-Path
Get-Location Set-Location Push-Location Pop-Location Get-PSDrive Get-Process Stop-Process Start-Process Wait-Process
Get-Service Start-Service Stop-Service Restart-Service Set-Service Get-Command Get-Help Get-Member Get-Alias
Select-Object Where-Object ForEach-Object Sort-Object Group-Object Measure-Object Compare-Object Tee-Object New-Object
Select-String Select-Xml Format-Table Format-List Format-Wide Format-Custom Format-Hex Out-File Out-String Out-Null
Out-Host Write-Output Write-Host Write-Error Write-Warning Write-Verbose Read-Host ConvertTo-Json ConvertFrom-Json
ConvertTo-Csv ConvertFrom-Csv Import-Csv Export-Csv ConvertTo-Html ConvertTo-Xml Export-Clixml Import-Clixml
Get-Date Set-Date New-TimeSpan Get-Random Get-Unique Measure-Command Invoke-Expression Invoke-Command Invoke-Item
Invoke-WebRequest Invoke-RestMethod Start-Sleep Get-Variable Set-Variable New-Variable Remove-Variable Clear-Variable
Get-Host Get-Culture Get-Uptime Get-FileHash Get-Acl Set-Acl Get-Credential Get-History Clear-Host Expand-Archive
Compress-Archive Get-CimInstance Get-CimClass Invoke-CimMethod Get-WmiObject Get-Counter Get-EventLog Get-WinEvent
Get-Job Start-Job Receive-Job Wait-Job Stop-Job Remove-Job Get-NetTCPConnection Get-NetIPAddress Get-NetAdapter
Test-NetConnection Test-Connection Resolve-DnsName Get-Disk Get-Volume Get-Partition Get-PhysicalDisk
Get-ComputerInfo Get-HotFix Get-ExecutionPolicy Set-ExecutionPolicy Get-Module Import-Module Get-ScheduledTask
Start-ScheduledTask Get-LocalUser Get-ItemPropertyValue Get-PSProvider Add-Member Add-Type Update-TypeData
ConvertFrom-StringData ConvertTo-SecureString Get-TypeData Join-String Split-String`.split(
		/\s+/,
	);

const PATTERN =
	/The term '([A-Za-z]+-[A-Za-z0-9]+)' is not recognized as (?:the|a) name of a cmdlet/g;

function distance(a: string, b: string): number {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	const row = Array.from({ length: y.length + 1 }, (_, i) => i);
	for (let i = 1; i <= x.length; i++) {
		let prev = row[0];
		row[0] = i;
		for (let j = 1; j <= y.length; j++) {
			const next = row[j];
			row[j] = Math.min(
				row[j] + 1,
				row[j - 1] + 1,
				prev + (x[i - 1] === y[j - 1] ? 0 : 1),
			);
			prev = next;
		}
	}
	return row[y.length];
}

/** The real cmdlets nearest to a made-up one, best first (at most three). */
export function nearestCmdlets(name: string): string[] {
	const [verb, noun = ""] = name.split("-");
	const scored = CMDLETS.filter(
		(c) => c.toLowerCase() !== name.toLowerCase(),
	).map((cmdlet) => {
		const [v, n] = cmdlet.split("-");
		const sameNoun = n.toLowerCase() === noun.toLowerCase();
		const sameVerb = v.toLowerCase() === verb.toLowerCase();
		const contains =
			noun.length >= 3 &&
			(n.toLowerCase().includes(noun.toLowerCase()) ||
				noun.toLowerCase().includes(n.toLowerCase()));
		const nounGap = distance(n, noun) / Math.max(n.length, noun.length, 1);
		const score =
			(sameNoun ? 0 : contains ? 0.35 : nounGap) + (sameVerb ? 0 : 0.5);
		return { cmdlet, score };
	});
	return scored
		.filter((entry) => entry.score <= 0.85)
		.sort((a, b) => a.score - b.score)
		.slice(0, 3)
		.map((entry) => entry.cmdlet);
}

/** A line for each made-up cmdlet the output reports, or "". */
export function unknownCmdletNote(output: string): string {
	const names = new Set<string>();
	for (const match of output.matchAll(PATTERN)) names.add(match[1]);
	const lines: string[] = [];
	for (const name of names) {
		if (CMDLETS.some((c) => c.toLowerCase() === name.toLowerCase())) continue;
		const near = nearestCmdlets(name);
		const noun = name.split("-")[1];
		lines.push(
			`[\`${name}\` is not a PowerShell command.${near.length ? ` Nearest real ones: ${near.join(", ")}.` : ""} \`Get-Command *${noun}*\` lists the installed ones.]`,
		);
	}
	return lines.length ? `\n${lines.join("\n")}` : "";
}
