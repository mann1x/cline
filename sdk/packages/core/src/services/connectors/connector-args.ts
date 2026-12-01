const INTERACTIVE_FLAGS = new Set(["-i", "--interactive"]);

/**
 * The arguments a bot is restarted with: no `-i`, and no `--cwd`. A bot has
 * no folder of its own; its sessions use the hub's (ensureHubWorkspace), so
 * the folder the starting process happened to be in is not kept (it was VS
 * Code's install folder from the Messaging tab, pandorum 2026-12-01).
 */
export function normalizeReconnectArgs(args: readonly string[]): string[] {
	const normalized: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (INTERACTIVE_FLAGS.has(arg) || arg.startsWith("--cwd=")) continue;
		if (arg === "--cwd") {
			index += 1;
			continue;
		}
		normalized.push(arg);
	}
	return normalized;
}
