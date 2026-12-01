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
		shellArgs: ["-NoLogo", "-NoProfile", "-NoExit", "-Command", `try { . '${quoted}' } catch {}`],
	}
}
