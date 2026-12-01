import { existsSync } from "node:fs"
import { basename, join } from "node:path"

/**
 * Starting Cerebriline's PowerShell terminals without the user's profile.
 *
 * A profile runs in every PowerShell the terminal starts, and also in every
 * `pwsh -Command` a model runs inside it. On pandorum (2026-12-01) one module
 * in the PowerShell 7 profile (PowerToys' WinGet CommandNotFound) held each
 * such process open for 30 s after its command had finished, so a one-line
 * check took 31 s.
 *
 * VS Code injects its shell integration only into a PowerShell started with
 * no arguments of its own, and Cerebriline needs that integration to see where
 * a command's output starts and ends. So with `-NoProfile` the terminal loads
 * VS Code's own `shellIntegration.ps1`, the way VS Code's manual setup does.
 */

/**
 * The property a PowerShell terminal reports its real exit code under.
 *
 * VS Code's PowerShell integration reports only `[int]!$?`: 0, or 1 for any
 * failure. On pandorum (2026-12-01) a program exiting 9 came back as "exit
 * code 1" every time, the one fact about a failure the model is given.
 */
export const POWERSHELL_EXIT_CODE_PROPERTY = "ClineExitCode"

/**
 * One statement that makes a PowerShell terminal report a program's real
 * exit code.
 *
 * VS Code's prompt function writes its 0/1 and then calls the user's original
 * prompt, kept in `$Global:__VSCodeState.OriginalPrompt`. This wraps that
 * original prompt to write `OSC 633 ; P ; ClineExitCode=<$LASTEXITCODE>`,
 * which lands before VS Code's command-finished marker, inside the command's
 * output. VS Code's 0/1 still decides whether the command failed; this only
 * says which code a failing program returned. `$LASTEXITCODE` is reset after
 * each command, so a failing cmdlet after a failing program is not reported
 * with the program's old code. `$?` is put back before the user's prompt
 * runs, so a prompt that shows failures still does. Idempotent, and does
 * nothing where VS Code's integration is not loaded.
 */
export const POWERSHELL_EXIT_CODE_REPORTER =
	"if ($Global:__VSCodeState -and -not $Global:__ClineExitPrompt) { " +
	"$Global:__ClineExitPrompt = $Global:__VSCodeState.OriginalPrompt; " +
	"$Global:__VSCodeState.OriginalPrompt = { $ok = $?; " +
	"$c = [int]$Global:LASTEXITCODE; $Global:LASTEXITCODE = 0; " +
	`[Console]::Write("$([char]27)]633;P;${POWERSHELL_EXIT_CODE_PROPERTY}=$c$([char]7)"); ` +
	"if (-not $ok) { Write-Error 'failure' -ea Ignore }; " +
	"$Global:__ClineExitPrompt.Invoke() } }"

/** Where VS Code keeps its PowerShell integration script, under `vscode.env.appRoot`. */
export function powershellIntegrationScript(appRoot: string): string {
	return join(appRoot, "out", "vs", "workbench", "contrib", "terminal", "common", "scripts", "shellIntegration.ps1")
}

export function isPowerShell(shellPath: string | undefined): boolean {
	if (!shellPath) {
		return false
	}
	const name = basename(shellPath.replace(/\\/g, "/")).toLowerCase()
	return name === "pwsh" || name === "pwsh.exe" || name === "powershell" || name === "powershell.exe"
}

/**
 * The launch for a PowerShell terminal without the profile, or `undefined` to
 * start the shell as usual: it is not PowerShell, or the integration script is
 * missing (then the profile still loads, rather than losing the integration).
 */
export function powershellNoProfileLaunch(
	shellPath: string | undefined,
	appRoot: string | undefined,
	fileExists: (path: string) => boolean = existsSync,
): { shellPath: string; shellArgs: string[] } | undefined {
	if (!shellPath || !appRoot || !isPowerShell(shellPath)) {
		return undefined
	}
	const script = powershellIntegrationScript(appRoot)
	if (!fileExists(script)) {
		return undefined
	}
	// Same form as VS Code's own injection: a failed load leaves a plain shell.
	const quoted = script.replace(/'/g, "''")
	return {
		shellPath,
		shellArgs: [
			"-NoLogo",
			"-NoProfile",
			"-NoExit",
			"-Command",
			`try { . '${quoted}' } catch {}; ${POWERSHELL_EXIT_CODE_REPORTER}`,
		],
	}
}
