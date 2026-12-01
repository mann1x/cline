import { describe, expect, it } from "vitest"
import { isPowerShell, powershellIntegrationScript, powershellNoProfileLaunch } from "./powershell-profile"

describe("PowerShell without the profile", () => {
	const appRoot = "C:\\Program Files\\Microsoft VS Code\\661626d0e7\\resources\\app"
	const present = () => true

	it("recognises PowerShell 5 and 7 by file name only", () => {
		expect(isPowerShell("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe(true)
		expect(isPowerShell("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(true)
		expect(isPowerShell("/usr/bin/pwsh")).toBe(true)
		expect(isPowerShell("C:\\Windows\\System32\\cmd.exe")).toBe(false)
		expect(isPowerShell("/bin/bash")).toBe(false)
		expect(isPowerShell(undefined)).toBe(false)
	})

	it("skips the profile and loads VS Code's integration itself", () => {
		const launch = powershellNoProfileLaunch("C:\\Program Files\\PowerShell\\7\\pwsh.exe", appRoot, present)
		expect(launch?.shellPath).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
		expect(launch?.shellArgs.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NoExit", "-Command"])
		expect(launch?.shellArgs[4]).toBe(`try { . '${powershellIntegrationScript(appRoot)}' } catch {}`)
	})

	it("starts the shell as usual when it cannot keep the integration", () => {
		expect(powershellNoProfileLaunch("C:\\Program Files\\PowerShell\\7\\pwsh.exe", appRoot, () => false)).toBeUndefined()
		expect(powershellNoProfileLaunch("/bin/bash", appRoot, present)).toBeUndefined()
		expect(powershellNoProfileLaunch("pwsh.exe", undefined, present)).toBeUndefined()
	})

	it("escapes a quote in the script's path", () => {
		const launch = powershellNoProfileLaunch("pwsh.exe", "C:\\Users\\o'brien\\vscode", present)
		expect(launch?.shellArgs[4]).toContain("o''brien")
	})
})
