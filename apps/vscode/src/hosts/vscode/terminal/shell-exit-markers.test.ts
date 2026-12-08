import { describe, expect, it } from "vitest"
import { POWERSHELL_EXIT_CODE_REPORTER } from "./powershell-profile"
import {
	BASH_EXIT_CODE_REPORTER,
	exitCodeReporterFor,
	FISH_EXIT_CODE_REPORTER,
	markedShell,
	ZSH_EXIT_CODE_REPORTER,
} from "./shell-exit-markers"

describe("the mark each shell prints at its own prompt", () => {
	it("knows the shells VS Code integrates, on every platform", () => {
		expect(markedShell("/bin/bash")).toBe("bash")
		expect(markedShell("C:\\Program Files\\Git\\bin\\bash.exe")).toBe("bash")
		expect(markedShell("/usr/bin/zsh")).toBe("zsh")
		expect(markedShell("/opt/homebrew/bin/fish")).toBe("fish")
		expect(markedShell("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("pwsh")
		expect(markedShell("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe("pwsh")
		expect(markedShell("C:\\Windows\\System32\\cmd.exe")).toBeUndefined()
		expect(markedShell("/bin/sh")).toBeUndefined()
		expect(markedShell(undefined)).toBeUndefined()
	})

	it("picks the statement for the shell", () => {
		expect(exitCodeReporterFor("/bin/bash")).toBe(BASH_EXIT_CODE_REPORTER)
		expect(exitCodeReporterFor("/bin/zsh")).toBe(ZSH_EXIT_CODE_REPORTER)
		expect(exitCodeReporterFor("/usr/bin/fish")).toBe(FISH_EXIT_CODE_REPORTER)
		expect(exitCodeReporterFor("pwsh")).toBe(POWERSHELL_EXIT_CODE_REPORTER)
		expect(exitCodeReporterFor("cmd.exe")).toBeUndefined()
	})

	it("prints the property the terminal already reads, on one line, only where the integration is loaded", () => {
		for (const statement of [BASH_EXIT_CODE_REPORTER, ZSH_EXIT_CODE_REPORTER, FISH_EXIT_CODE_REPORTER]) {
			expect(statement).toContain("\\e]633;P;ClineExitCode=%s\\a")
			expect(statement).not.toContain("\n")
		}
		expect(BASH_EXIT_CODE_REPORTER).toMatch(/^if builtin declare -F __vsc_command_complete/)
		expect(ZSH_EXIT_CODE_REPORTER).toMatch(/^if \(\( \$\+functions\[__vsc_command_complete\] \)\)/)
		expect(FISH_EXIT_CODE_REPORTER).toMatch(/^if functions -q __vsc_esc/)
	})
})
