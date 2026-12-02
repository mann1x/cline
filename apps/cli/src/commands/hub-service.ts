/**
 * `cline hub service`: the hub as an OS service (PLAN-messaging-gateway,
 * "Windows: the CerebrilineHub service").
 *
 * `install` stages this CLI and the service host under the data directory,
 * writes the host's `service.json`, and registers the service with one UAC
 * prompt. From then on the service runs the hub as this user, at boot with
 * `--auto`, and `start`, `stop` and `status` need no elevation.
 *
 * The staged copy is what the service runs, not this executable: updating
 * the CLI never meets a file the service holds open, and a reinstall moves
 * the service to the new version.
 */

import { execFile } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { stageUnixRuntime, unixServiceBackend } from "./hub-service-unix";

export const HUB_SERVICE_NAME = "CerebrilineHub";
export const HUB_SERVICE_HOST_EXE = "cerebriline-hub-service.exe";

/**
 * Variables that move the data directory or its files. The service starts
 * with the user's plain environment, so whichever of these this shell has
 * set must travel in `service.json`, or the service's hub would use another
 * data directory than the clients that installed it.
 */
export const HUB_SERVICE_PASSED_ENV: readonly string[] = [
	"CEREBRILINE_DIR",
	"CEREBRILINE_DATA_DIR",
	"CLINE_DIR",
	"CLINE_DATA_DIR",
	"CLINE_PROVIDER_SETTINGS_PATH",
	"CLINE_GLOBAL_SETTINGS_PATH",
	"CLINE_MCP_SETTINGS_PATH",
	"CLINE_SESSION_DATA_DIR",
	"CLINE_DB_DATA_DIR",
	"CLINE_CONNECTOR_DATA_DIR",
	"CLINE_CONNECTOR_SETTINGS_PATH",
	"CLINE_CONNECTORS_DB_PATH",
	"CLINE_CRON_DB_PATH",
	"CLINE_TASKS_DB_PATH",
	"CLINE_TEAM_DATA_DIR",
	"CLINE_BUILD_ENV",
	"MSYS2_PATH_TYPE",
];

export interface HubServiceConfig {
	user: string;
	command: string[];
	cwd: string;
	env: Record<string, string>;
	hubEnv: Record<string, string>;
	stopCommands: string[][];
	stopTimeoutSecs: number;
}

export interface HubServicePaths {
	serviceDir: string;
	hostPath: string;
	configPath: string;
	runtimePath: string;
}

export function resolveHubServicePaths(
	dataDir: string,
	version: string,
	platform: NodeJS.Platform = process.platform,
): HubServicePaths {
	const serviceDir = join(dataDir, "hub", "service");
	return {
		serviceDir,
		hostPath: join(serviceDir, HUB_SERVICE_HOST_EXE),
		configPath: join(serviceDir, "service.json"),
		runtimePath: join(
			dataDir,
			"hub",
			"runtime",
			version,
			platform === "win32" ? "cline.exe" : "cline",
		),
	};
}

/** What the host runs: the staged CLI as the hub, and how to drain it. */
export function buildHubServiceConfig(input: {
	user: string;
	runtimePath: string;
	cwd: string;
	env: Record<string, string | undefined>;
}): HubServiceConfig {
	const env: Record<string, string> = {};
	for (const name of HUB_SERVICE_PASSED_ENV) {
		const value = input.env[name]?.trim();
		if (value) {
			env[name] = value;
		}
	}
	const cli = input.runtimePath;
	return {
		user: input.user,
		command: [cli, "--cline-hub-daemon", "--cwd", input.cwd],
		cwd: input.cwd,
		env,
		// For the hub only. In `env`, the stop commands would boot as a second
		// hub and refuse (pandorum, 2026-11-30).
		hubEnv: {
			CLINE_RUN_AS_HUB_DAEMON: "1",
			CLINE_NO_INTERACTIVE: "1",
			// Without it the hub cannot start the saved connectors.
			CLINE_CONNECTOR_CLI_LAUNCH: JSON.stringify({
				launcher: cli,
				connectArgsPrefix: ["connect"],
				cwd: input.cwd,
			}),
		},
		stopCommands: [
			[cli, "hub", "drain", "--reason", "service stop", "--wait", "45"],
			[cli, "hub", "stop"],
		],
		stopTimeoutSecs: 60,
	};
}

/** The SID in `whoami /user /fo csv /nh` output: `"host\user","S-1-5-…"`. */
export function parseWhoamiSid(output: string): string | undefined {
	return output.match(/"(S-1-[0-9-]+)"/)?.[1];
}

/** A PowerShell single-quoted string. */
export function psQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

/** The PowerShell that runs `host args` elevated and exits with its code. */
export function elevatedHostScript(
	hostPath: string,
	args: string[],
	/** PowerShell run after the host under the same prompt; failures ignored. */
	after: string[] = [],
): string {
	const list = args.map(psQuote).join(", ");
	if (after.length === 0) {
		return [
			"$ErrorActionPreference = 'Stop'",
			`$p = Start-Process -FilePath ${psQuote(hostPath)} -ArgumentList @(${list}) -Verb RunAs -Wait -PassThru -WindowStyle Hidden`,
			"exit $p.ExitCode",
		].join("; ");
	}
	// One administrator prompt for both: an elevated PowerShell runs the host,
	// then the rest, and exits with the host's code.
	const inner = [
		`& ${psQuote(hostPath)} @(${list})`,
		"$code = $LASTEXITCODE",
		...after.map((line) => `try { ${line} } catch {}`),
		"exit $code",
	].join("; ");
	const encoded = Buffer.from(inner, "utf16le").toString("base64");
	return [
		"$ErrorActionPreference = 'Stop'",
		`$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NonInteractive', '-EncodedCommand', '${encoded}') -Verb RunAs -Wait -PassThru -WindowStyle Hidden`,
		"exit $p.ExitCode",
	].join("; ");
}

/** The firewall rule that lets paired hubs reach this one (Private networks). */
export const HUB_FIREWALL_RULE = "Cerebriline hub (other hubs)";

/**
 * Lets other hubs reach the hub's listener: Windows Firewall blocks a
 * service's inbound connections and no prompt ever shows for it. Per program,
 * so a changed port needs no new rule; Private networks only. Nothing
 * listens unless "Let other hubs connect" is on.
 */
export function hubFirewallCommands(runtimePath: string): string[] {
	const name = `name=${psQuote(HUB_FIREWALL_RULE)}`;
	return [
		`netsh advfirewall firewall delete rule ${name} | Out-Null`,
		`netsh advfirewall firewall add rule ${name} dir=in action=allow program=${psQuote(runtimePath)} protocol=TCP profile=private | Out-Null`,
	];
}

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

function run(file: string, args: string[]): Promise<RunResult> {
	return new Promise((resolve) => {
		execFile(
			file,
			args,
			{ windowsHide: true, timeout: 180_000 },
			(error, stdout, stderr) => {
				const code =
					error && typeof (error as { code?: unknown }).code === "number"
						? ((error as { code: number }).code ?? 1)
						: error
							? 1
							: 0;
				resolve({ code, stdout: String(stdout), stderr: String(stderr) });
			},
		);
	});
}

function powershell(script: string): Promise<RunResult> {
	const root = process.env.SystemRoot?.trim() || "C:\\Windows";
	return run(`${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, [
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy",
		"Bypass",
		"-EncodedCommand",
		Buffer.from(script, "utf16le").toString("base64"),
	]);
}

function sameFile(a: string, b: string): boolean {
	try {
		const sa = statSync(a);
		const sb = statSync(b);
		return sa.size === sb.size && sa.mtimeMs === sb.mtimeMs;
	} catch {
		return false;
	}
}

/**
 * The command launcher beside the staged runtime (`assets/sandbox`), copied
 * from beside the CLI being installed. Hub sessions are sandboxed by default
 * and find the launcher next to their executable; without it every command
 * they run is refused. Nothing to copy when the CLI has none.
 */
export function stageSandboxAssets(cliPath: string, runtimePath: string): void {
	const cliDir = dirname(cliPath);
	const source = [
		join(cliDir, "assets", "sandbox"),
		join(cliDir, "..", "assets", "sandbox"),
	].find((candidate) => existsSync(candidate));
	if (!source) return;
	const target = join(dirname(runtimePath), "assets", "sandbox");
	mkdirSync(target, { recursive: true });
	cpSync(source, target, { recursive: true, force: true });
}

function stage(source: string, target: string): void {
	if (existsSync(target) && sameFile(source, target)) {
		return;
	}
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(source, target);
}

export interface HubServiceInstallInput {
	dataDir: string;
	version: string;
	/** This CLI, compiled; a source checkout cannot be staged. */
	cliPath: string;
	/** The host to stage; beside the CLI when unset. */
	hostSource?: string;
	cwd?: string;
	/** Unset: keep what an installed service has (a reinstall is an update). */
	autoStart?: boolean;
	/** Stops a hub started the ordinary way: two hubs cannot share a data dir. */
	stopDetachedHub: () => Promise<boolean>;
	log: (line: string) => void;
}

async function hostCommand(hostPath: string, verb: string): Promise<string> {
	const result = await run(hostPath, [verb]);
	const text = `${result.stdout}${result.stderr}`.trim();
	if (result.code !== 0) {
		throw new Error(text || `${HUB_SERVICE_HOST_EXE} ${verb} failed`);
	}
	return text;
}

function requireWindows(): void {
	if (process.platform !== "win32") {
		throw new Error(
			`The hub service runs on Windows, Linux (systemd) and macOS (launchd), not on ${process.platform}.`,
		);
	}
}

/** Linux and macOS: stage the CLI, write service.json, then the unit. */
async function installUnixHubService(
	input: HubServiceInstallInput,
	backend: NonNullable<ReturnType<typeof unixServiceBackend>>,
): Promise<void> {
	const paths = resolveHubServicePaths(input.dataDir, input.version);
	await backend.control("stop", paths.configPath).catch(() => undefined);
	if (await input.stopDetachedHub()) {
		input.log("Stopped the hub that was running outside the service.");
	}
	stageUnixRuntime(input.cliPath, paths.runtimePath);
	stageSandboxAssets(input.cliPath, paths.runtimePath);
	const config = buildHubServiceConfig({
		user: userInfo().username,
		runtimePath: paths.runtimePath,
		cwd: input.cwd ?? homedir(),
		env: process.env,
	});
	mkdirSync(paths.serviceDir, { recursive: true });
	writeFileSync(paths.configPath, `${JSON.stringify(config, null, "\t")}\n`);
	await backend.install(input, config, paths);
}

export async function installHubService(
	input: HubServiceInstallInput,
): Promise<void> {
	const unix = unixServiceBackend();
	if (unix) {
		return await installUnixHubService(input, unix);
	}
	requireWindows();
	const paths = resolveHubServicePaths(input.dataDir, input.version);
	const hostSource =
		input.hostSource ?? join(dirname(input.cliPath), HUB_SERVICE_HOST_EXE);
	if (!existsSync(hostSource)) {
		throw new Error(
			`No ${HUB_SERVICE_HOST_EXE} at ${hostSource}; pass --host <path>.`,
		);
	}
	// An update keeps Start at boot as the person set it: every reinstall
	// used to make the service manual again.
	const autoStart =
		input.autoStart ??
		parseScQc((await run(scPath(), ["qc", HUB_SERVICE_NAME])).stdout)
			.startType === "auto";
	// A running service holds the staged files open, and would restart a hub
	// stopped under it. By name: an earlier install may have staged the host
	// elsewhere.
	await stopServiceByName();
	if (await input.stopDetachedHub()) {
		input.log("Stopped the hub that was running outside the service.");
	}
	stage(input.cliPath, paths.runtimePath);
	stageSandboxAssets(input.cliPath, paths.runtimePath);
	stage(hostSource, paths.hostPath);
	const config = buildHubServiceConfig({
		user: userInfo().username,
		runtimePath: paths.runtimePath,
		cwd: input.cwd ?? homedir(),
		env: process.env,
	});
	writeFileSync(paths.configPath, `${JSON.stringify(config, null, "\t")}\n`);
	const whoami = await run("whoami", ["/user", "/fo", "csv", "/nh"]);
	const sid = parseWhoamiSid(whoami.stdout);
	if (!sid) {
		throw new Error(`Could not read your SID from whoami: ${whoami.stdout}`);
	}
	input.log(
		"Windows asks once for administrator rights to register the service.",
	);
	const elevated = await powershell(
		elevatedHostScript(
			paths.hostPath,
			["install", "--sid", sid, ...(autoStart ? ["--auto"] : [])],
			hubFirewallCommands(paths.runtimePath),
		),
	);
	if (elevated.code !== 0) {
		const detail = elevated.stderr.trim().split(/\r?\n/)[0] ?? "";
		throw new Error(
			/cancel/i.test(detail)
				? "The administrator prompt was declined; nothing was installed."
				: `Registering the service failed (exit ${elevated.code})${detail ? `: ${detail}` : ""}.`,
		);
	}
	input.log(await hostCommand(paths.hostPath, "start"));
	input.log(
		`${HUB_SERVICE_NAME} runs ${paths.runtimePath} as ${config.user}${autoStart ? ", from boot" : ""}. Its log: ${join(paths.serviceDir, "service.log")}`,
	);
}

/** Stops CerebrilineHub if it is installed and running (the user's ACE allows it). */
async function stopServiceByName(): Promise<void> {
	const query = await run("sc.exe", ["query", HUB_SERVICE_NAME]);
	if (query.code !== 0 || /STOPPED/.test(query.stdout)) {
		return;
	}
	await run("sc.exe", ["stop", HUB_SERVICE_NAME]);
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		const state = await run("sc.exe", ["query", HUB_SERVICE_NAME]);
		if (/STOPPED/.test(state.stdout)) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 1_000));
	}
	throw new Error(`${HUB_SERVICE_NAME} did not stop within 90 s.`);
}

export async function uninstallHubService(dataDir: string): Promise<string> {
	const unix = unixServiceBackend();
	if (unix) {
		return await unix.uninstall(resolveHubServicePaths(dataDir, "").configPath);
	}
	requireWindows();
	const hostPath = resolveHubServicePaths(dataDir, "").hostPath;
	if (!existsSync(hostPath)) {
		throw new Error(`The service host is not installed (${hostPath}).`);
	}
	const elevated = await powershell(
		elevatedHostScript(hostPath, ["uninstall"]),
	);
	if (elevated.code !== 0) {
		throw new Error(
			`Removing the service failed (exit ${elevated.code}): ${elevated.stderr.trim().split(/\r?\n/)[0] ?? ""}`,
		);
	}
	return `Removed ${HUB_SERVICE_NAME}.`;
}

export async function controlHubService(
	dataDir: string,
	verb: "start" | "stop" | "status",
): Promise<string> {
	const unix = unixServiceBackend();
	if (unix) {
		return await unix.control(
			verb,
			resolveHubServicePaths(dataDir, "").configPath,
		);
	}
	requireWindows();
	const hostPath = resolveHubServicePaths(dataDir, "").hostPath;
	if (!existsSync(hostPath)) {
		throw new Error(
			`${HUB_SERVICE_NAME} is not installed; \`cline hub service install\` installs it.`,
		);
	}
	return await hostCommand(hostPath, verb);
}

export type HubServiceState =
	| "running"
	| "stopped"
	| "starting"
	| "stopping"
	| "paused"
	| "unknown";

/** What `hub service status --json` reports; read without elevation. */
export interface HubServiceDescription {
	installed: boolean;
	state: HubServiceState;
	/** `auto` starts at boot (delayed), `manual` when asked, `disabled` never. */
	startType?: "auto" | "manual" | "disabled";
	delayed?: boolean;
	/** The last stop's Win32 and service exit codes (0 = clean). */
	exitCode?: number;
	serviceExitCode?: number;
	log?: string;
	logTail?: string[];
}

/** `sc.exe query` text: its STATE and exit codes. */
export function parseScQuery(text: string): {
	state: HubServiceState;
	exitCode?: number;
	serviceExitCode?: number;
} {
	const stateCode = text.match(/STATE\s*:\s*(\d+)/)?.[1];
	const states: Record<string, HubServiceState> = {
		"1": "stopped",
		"2": "starting",
		"3": "stopping",
		"4": "running",
		"5": "starting",
		"6": "paused",
		"7": "paused",
	};
	const num = (re: RegExp) => {
		const value = text.match(re)?.[1];
		return value === undefined ? undefined : Number(value);
	};
	return {
		state: (stateCode && states[stateCode]) || "unknown",
		exitCode: num(/WIN32_EXIT_CODE\s*:\s*(\d+)/),
		serviceExitCode: num(/SERVICE_EXIT_CODE\s*:\s*(\d+)/),
	};
}

/** `sc.exe qc` text: its START_TYPE. */
export function parseScQc(text: string): {
	startType?: "auto" | "manual" | "disabled";
	delayed?: boolean;
} {
	const match = text.match(
		/START_TYPE\s*:\s*(\d+)\s+([A-Z_]+)(\s*\(DELAYED\))?/,
	);
	if (!match) return {};
	const startType =
		match[1] === "2"
			? "auto"
			: match[1] === "3"
				? "manual"
				: match[1] === "4"
					? "disabled"
					: undefined;
	return { startType, delayed: Boolean(match[3]) };
}

function scPath(): string {
	return `${process.env.SystemRoot?.trim() || "C:\\Windows"}\\System32\\sc.exe`;
}

export async function describeHubService(
	dataDir: string,
): Promise<HubServiceDescription> {
	const unix = unixServiceBackend();
	if (unix) {
		return await unix.describe(resolveHubServicePaths(dataDir, "").serviceDir);
	}
	requireWindows();
	const query = await run(scPath(), ["query", HUB_SERVICE_NAME]);
	// 1060: the service does not exist.
	if (query.code !== 0 || /1060/.test(query.stdout)) {
		return { installed: false, state: "stopped" };
	}
	const qc = await run(scPath(), ["qc", HUB_SERVICE_NAME]);
	const log = join(
		resolveHubServicePaths(dataDir, "").serviceDir,
		"service.log",
	);
	let logTail: string[] | undefined;
	try {
		logTail = readFileSync(log, "utf8").trimEnd().split(/\r?\n/).slice(-5);
	} catch {
		logTail = undefined;
	}
	return {
		installed: true,
		...parseScQuery(query.stdout),
		...parseScQc(qc.stdout),
		log,
		logTail,
	};
}

/** Start at boot (delayed) or only when asked; asks for administrator rights. */
export async function setHubServiceAutostart(on: boolean): Promise<string> {
	const unix = unixServiceBackend();
	if (unix) {
		return await unix.setAutostart(on);
	}
	requireWindows();
	const result = await powershell(
		elevatedHostScript(scPath(), [
			"config",
			HUB_SERVICE_NAME,
			"start=",
			on ? "delayed-auto" : "demand",
		]),
	);
	if (result.code !== 0) {
		throw new Error(
			`${result.stdout}${result.stderr}`.trim() ||
				"Changing the start type failed (administrator rights refused?).",
		);
	}
	return on
		? `${HUB_SERVICE_NAME} starts at boot.`
		: `${HUB_SERVICE_NAME} starts only when asked.`;
}
