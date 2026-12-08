import { basename } from "node:path"
import { POWERSHELL_EXIT_CODE_PROPERTY, POWERSHELL_EXIT_CODE_REPORTER } from "./powershell-profile"

/**
 * A mark only the terminal's own shell prints at its prompt.
 *
 * VS Code's shell integration ends a command with `OSC 633 ; D` when a prompt
 * comes back. Other programs can print that too: the Python extension's
 * `pythonrc.py` makes the Python REPL's `>>>` print A/B/C/D like a shell, and
 * a nested bash or zsh whose rc file loads VS Code's integration does the
 * same. So a D alone does not say the shell got its prompt back. On pandorum
 * (2026-12-08) an interactive Python looked like a finished command, and the
 * next eleven commands were typed into it.
 *
 * Each statement below wraps the function the terminal's shell prints D from,
 * so that it prints `OSC 633 ; P ; ClineExitCode=<code>` first. The wrapper
 * lives only in that one shell process: functions are not inherited, so a
 * nested shell, a REPL or any other program's prompt prints D without it.
 * The terminal manager reads that as "ended at someone else's prompt" once
 * the terminal has printed the mark at least once (shell-prompt-verdict.ts).
 *
 * Every one is idempotent, one line, and does nothing where VS Code's
 * integration is not loaded; it is sent in front of the first command in a
 * terminal. The code reported is the one D carries in these shells (bash,
 * zsh and fish report the real exit code already; PowerShell does not, see
 * powershell-profile.ts).
 */

const MARK = `\\e]633;P;${POWERSHELL_EXIT_CODE_PROPERTY}=%s\\a`

/**
 * bash: `__vsc_command_complete` prints D at each prompt after the first. The
 * original is copied under another name with `declare -f`, the way bash
 * copies a function, and called after the mark.
 */
export const BASH_EXIT_CODE_REPORTER =
	"if builtin declare -F __vsc_command_complete >/dev/null && ! builtin declare -F __cline_vsc_cc >/dev/null; then " +
	'__cline_f="$(builtin declare -f __vsc_command_complete)"; ' +
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a bash parameter expansion, sent to the shell as written
	'builtin eval "__cline_vsc_cc${__cline_f#__vsc_command_complete}"; builtin unset __cline_f; ' +
	`__vsc_command_complete() { [[ -n "\${__vsc_first_prompt-}" ]] && builtin printf '${MARK}' "\${__vsc_status-}"; __cline_vsc_cc "$@"; }; fi`

/** zsh: the same function, copied through the `functions` table. */
export const ZSH_EXIT_CODE_REPORTER =
	"if (( $+functions[__vsc_command_complete] )) && ! (( $+functions[__cline_vsc_cc] )); then " +
	"functions[__cline_vsc_cc]=$functions[__vsc_command_complete]; " +
	`__vsc_command_complete() { builtin printf '${MARK}' "\${__vsc_status-}"; __cline_vsc_cc "$@"; }; fi`

/**
 * fish: D comes from `__vsc_esc D $status` in a `fish_postexec` handler, so
 * `__vsc_esc` is wrapped and marks only its D.
 */
export const FISH_EXIT_CODE_REPORTER =
	"if functions -q __vsc_esc; and not functions -q __cline_vsc_esc; " +
	"functions -c __vsc_esc __cline_vsc_esc; " +
	`function __vsc_esc; if test "$argv[1]" = D; builtin printf '${MARK}' "$argv[2]"; end; __cline_vsc_esc $argv; end; end`

export type MarkedShell = "bash" | "zsh" | "fish" | "pwsh"

/** Which of the shells VS Code integrates this is, by its executable's name. */
export function markedShell(shellPath: string | undefined): MarkedShell | undefined {
	if (!shellPath) {
		return undefined
	}
	const name = basename(shellPath.replace(/\\/g, "/"))
		.toLowerCase()
		.replace(/\.exe$/, "")
	if (name === "bash") return "bash"
	if (name === "zsh") return "zsh"
	if (name === "fish") return "fish"
	if (name === "pwsh" || name === "powershell" || name === "pwsh-preview") return "pwsh"
	return undefined
}

/**
 * The statement that makes this shell print its mark, or undefined for a
 * shell VS Code does not integrate (Command Prompt, sh, ksh). There the
 * terminal never prints the mark, and no command is ever judged by it.
 */
export function exitCodeReporterFor(shellPath: string | undefined): string | undefined {
	switch (markedShell(shellPath)) {
		case "bash":
			return BASH_EXIT_CODE_REPORTER
		case "zsh":
			return ZSH_EXIT_CODE_REPORTER
		case "fish":
			return FISH_EXIT_CODE_REPORTER
		case "pwsh":
			return POWERSHELL_EXIT_CODE_REPORTER
		default:
			return undefined
	}
}
