/**
 * `cline hub service` on Linux and macOS: the counterpart of the Windows
 * CerebrilineHub service, with what each system already has.
 *
 * - Linux: a systemd user unit. No root to install; it starts at login, and
 *   at boot when lingering is on for the user (`loginctl enable-linger`),
 *   which is "Start at boot" here.
 * - macOS: a LaunchAgent, started at login. Starting before anyone logs in
 *   needs a LaunchDaemon in /Library, which needs administrator rights; not
 *   offered yet.
 *
 * Both run the staged CLI (`hub/runtime/<version>/cline`), so updating the
 * CLI never replaces the file the service runs, and a reinstall moves the
 * service to the new version -- as on Windows.
 *
 * A stop drains first and waits for running turns (`hub drain --wait`):
 * systemd runs it as `ExecStop`; launchd has no stop command, so
 * `cline hub service stop` drains before stopping it, and the SIGTERM a
 * system shutdown sends takes the hub's own graceful shutdown.
 */

import { execFile } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type {
	HubServiceConfig,
	HubServiceDescription,
	HubServiceInstallInput,
	HubServiceState,
} from "./hub-service";

export const SYSTEMD_UNIT_NAME = "cerebriline-hub.service";
export const LAUNCHD_LABEL = "ai.cerebriline.hub";

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

function run(file: string, args: string[]): Promise<RunResult> {
	return new Promise((resolve) => {
		execFile(file, args, { timeout: 180_000 }, (error, stdout, stderr) => {
			const code =
				error && typeof (error as { code?: unknown }).code === "number"
					? ((error as { code: number }).code ?? 1)
					: error
						? 1
						: 0;
			resolve({ code, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

async function must(file: string, args: string[]): Promise<string> {
	const result = await run(file, args);
	const text = `${result.stdout}${result.stderr}`.trim();
	if (result.code !== 0) {
		throw new Error(text || `${file} ${args.join(" ")} failed`);
	}
	return text;
}

function stageExecutable(source: string, target: string): void {
	try {
		const a = statSync(source);
		const b = statSync(target);
		if (a.size === b.size && a.mtimeMs === b.mtimeMs) return;
	} catch {
		// Not staged yet.
	}
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(source, target);
	chmodSync(target, 0o755);
}

function tail(path: string, lines = 5): string[] | undefined {
	try {
		return readFileSync(path, "utf8").trimEnd().split(/\r?\n/).slice(-lines);
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// systemd
// ---------------------------------------------------------------------------

/**
 * One word of a systemd command line or `Environment=` assignment.
 * Double-quoted with C escapes; `%` is a specifier and `$` a variable to
 * systemd, so both are doubled -- the connector launch spec is JSON.
 */
export function systemdQuote(value: string): string {
	const escaped = value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\n/g, "\\n")
		.replace(/%/g, "%%")
		.replace(/\$/g, "$$$$");
	return `"${escaped}"`;
}

/**
 * A path setting (`WorkingDirectory=`, `append:`): taken as written, so no
 * quotes -- systemd refuses a quoted one as "not absolute" -- and only its
 * specifiers escaped.
 */
export function systemdPath(value: string): string {
	return value.replace(/%/g, "%%");
}

function systemdCommand(words: readonly string[]): string {
	return words.map(systemdQuote).join(" ");
}

/**
 * The user unit. The hub-only variables go on `ExecStart` through `env`, not
 * in `Environment=`, which `ExecStop` would inherit: a stop command started
 * with `CLINE_RUN_AS_HUB_DAEMON` boots as a second hub (pandorum, 2026-11-30).
 */
export function buildSystemdUnit(
	config: HubServiceConfig,
	logPath: string,
): string {
	const hubEnv = Object.entries(config.hubEnv).map(
		([name, value]) => `${name}=${value}`,
	);
	const lines = [
		"[Unit]",
		"Description=Cerebriline hub",
		"After=network-online.target",
		"Wants=network-online.target",
		"",
		"[Service]",
		"Type=simple",
		`WorkingDirectory=${systemdPath(config.cwd)}`,
		...Object.entries(config.env).map(
			([name, value]) => `Environment=${systemdQuote(`${name}=${value}`)}`,
		),
		`ExecStart=${systemdCommand(["/usr/bin/env", ...hubEnv, ...config.command])}`,
		...config.stopCommands.map((words) => `ExecStop=${systemdCommand(words)}`),
		`TimeoutStopSec=${config.stopTimeoutSecs}`,
		// The hub stops its connectors itself; whatever is left after the stop
		// commands gets SIGTERM, then SIGKILL at the timeout.
		"KillMode=mixed",
		"Restart=on-failure",
		"RestartSec=5",
		`StandardOutput=append:${systemdPath(logPath)}`,
		`StandardError=append:${systemdPath(logPath)}`,
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	];
	return lines.join("\n");
}

function systemdUnitPath(): string {
	const base =
		process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
	return join(base, "systemd", "user", SYSTEMD_UNIT_NAME);
}

function systemctl(...args: string[]): Promise<RunResult> {
	return run("systemctl", ["--user", ...args]);
}

/** `systemctl show -p …` lines as a record. */
export function parseSystemdShow(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of text.split(/\r?\n/)) {
		const at = line.indexOf("=");
		if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
	}
	return out;
}

export function systemdState(show: Record<string, string>): HubServiceState {
	switch (show.ActiveState) {
		case "active":
			return "running";
		case "activating":
		case "reloading":
			return "starting";
		case "deactivating":
			return "stopping";
		case "inactive":
		case "failed":
			return "stopped";
		default:
			return "unknown";
	}
}

async function lingering(): Promise<boolean> {
	const result = await run("loginctl", [
		"show-user",
		userInfo().username,
		"-p",
		"Linger",
	]);
	return /Linger=yes/.test(result.stdout);
}

async function setLinger(on: boolean): Promise<void> {
	const verb = on ? "enable-linger" : "disable-linger";
	const result = await run("loginctl", [verb, userInfo().username]);
	if (result.code !== 0) {
		throw new Error(
			`loginctl ${verb} was refused (${`${result.stdout}${result.stderr}`.trim() || `exit ${result.code}`}). Run \`sudo loginctl ${verb} ${userInfo().username}\` once.`,
		);
	}
}

const systemd = {
	async install(
		input: HubServiceInstallInput,
		config: HubServiceConfig,
		paths: { serviceDir: string; runtimePath: string },
	): Promise<void> {
		if ((await run("systemctl", ["--user", "--version"])).code !== 0) {
			throw new Error(
				"systemctl --user is not available here; the hub service needs systemd.",
			);
		}
		const logPath = join(paths.serviceDir, "service.log");
		const unitPath = systemdUnitPath();
		mkdirSync(dirname(unitPath), { recursive: true });
		writeFileSync(unitPath, buildSystemdUnit(config, logPath));
		await must("systemctl", ["--user", "daemon-reload"]);
		await must("systemctl", ["--user", "enable", SYSTEMD_UNIT_NAME]);
		if (input.autoStart) {
			await setLinger(true);
		}
		await must("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
		input.log(
			`${SYSTEMD_UNIT_NAME} runs ${paths.runtimePath} as ${config.user}, from ${input.autoStart ? "boot" : "login"}. Its log: ${logPath}`,
		);
	},
	async uninstall(): Promise<string> {
		const unitPath = systemdUnitPath();
		if (!existsSync(unitPath)) {
			throw new Error(`The service is not installed (${unitPath}).`);
		}
		await systemctl("disable", "--now", SYSTEMD_UNIT_NAME);
		rmSync(unitPath, { force: true });
		await systemctl("daemon-reload");
		return `Removed ${SYSTEMD_UNIT_NAME}.`;
	},
	async control(verb: "start" | "stop" | "status"): Promise<string> {
		if (!existsSync(systemdUnitPath())) {
			throw new Error(
				`${SYSTEMD_UNIT_NAME} is not installed; \`cline hub service install\` installs it.`,
			);
		}
		if (verb === "status") {
			const result = await systemctl("is-active", SYSTEMD_UNIT_NAME);
			return `${SYSTEMD_UNIT_NAME}: ${result.stdout.trim() || "unknown"}`;
		}
		await must("systemctl", ["--user", verb, SYSTEMD_UNIT_NAME]);
		return `${SYSTEMD_UNIT_NAME}: ${verb === "start" ? "started" : "stopped"}`;
	},
	async describe(serviceDir: string): Promise<HubServiceDescription> {
		if (!existsSync(systemdUnitPath())) {
			return { installed: false, state: "stopped" };
		}
		const show = parseSystemdShow(
			(
				await systemctl(
					"show",
					SYSTEMD_UNIT_NAME,
					"-p",
					"ActiveState,UnitFileState,ExecMainStatus",
				)
			).stdout,
		);
		const enabled = show.UnitFileState === "enabled";
		const log = join(serviceDir, "service.log");
		return {
			installed: true,
			state: systemdState(show),
			startType: !enabled
				? "disabled"
				: (await lingering())
					? "auto"
					: "manual",
			...(show.ExecMainStatus && /^\d+$/.test(show.ExecMainStatus)
				? { serviceExitCode: Number(show.ExecMainStatus) }
				: {}),
			log,
			logTail: tail(log),
		};
	},
	async setAutostart(on: boolean): Promise<string> {
		await setLinger(on);
		return on
			? `${SYSTEMD_UNIT_NAME} starts at boot (lingering on for ${userInfo().username}).`
			: `${SYSTEMD_UNIT_NAME} starts when you log in.`;
	},
};

// ---------------------------------------------------------------------------
// launchd
// ---------------------------------------------------------------------------

function xml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * The LaunchAgent. launchd starts nothing but the hub, so the hub-only
 * variables can sit with the rest; the stop commands are run by
 * `cline hub service stop`, from the user's own environment.
 */
export function buildLaunchdPlist(
	config: HubServiceConfig,
	logPath: string,
): string {
	const env = { ...config.env, ...config.hubEnv };
	const strings = (values: readonly string[]) =>
		values.map((value) => `\t\t<string>${xml(value)}</string>`).join("\n");
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		`\t<string>${LAUNCHD_LABEL}</string>`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		strings(config.command),
		"\t</array>",
		"\t<key>WorkingDirectory</key>",
		`\t<string>${xml(config.cwd)}</string>`,
		"\t<key>EnvironmentVariables</key>",
		"\t<dict>",
		...Object.entries(env).flatMap(([name, value]) => [
			`\t\t<key>${xml(name)}</key>`,
			`\t\t<string>${xml(value)}</string>`,
		]),
		"\t</dict>",
		"\t<key>RunAtLoad</key>",
		"\t<true/>",
		// Back after a crash; not after a clean stop (`hub stop` exits 0).
		"\t<key>KeepAlive</key>",
		"\t<dict>",
		"\t\t<key>SuccessfulExit</key>",
		"\t\t<false/>",
		"\t</dict>",
		"\t<key>ExitTimeOut</key>",
		`\t<integer>${config.stopTimeoutSecs}</integer>`,
		"\t<key>StandardOutPath</key>",
		`\t<string>${xml(logPath)}</string>`,
		"\t<key>StandardErrorPath</key>",
		`\t<string>${xml(logPath)}</string>`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

function launchdPlistPath(): string {
	return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

function launchdTarget(): string {
	return `gui/${userInfo().uid}/${LAUNCHD_LABEL}`;
}

/** `launchctl print` text: its state and last exit code. */
export function parseLaunchctlPrint(text: string): {
	state: HubServiceState;
	serviceExitCode?: number;
} {
	const state = text.match(/^\s*state = (\w+)/m)?.[1];
	const exit = text.match(/^\s*last exit code = (-?\d+)/m)?.[1];
	return {
		state:
			state === "running"
				? "running"
				: state === "not"
					? "stopped"
					: state === "waiting" || state === "exited"
						? "stopped"
						: state
							? "unknown"
							: "stopped",
		...(exit !== undefined ? { serviceExitCode: Number(exit) } : {}),
	};
}

async function runStopCommands(config: HubServiceConfig | undefined) {
	for (const words of config?.stopCommands ?? []) {
		const [file, ...args] = words;
		if (file) await run(file, args);
	}
}

function readConfig(configPath: string): HubServiceConfig | undefined {
	try {
		return JSON.parse(readFileSync(configPath, "utf8")) as HubServiceConfig;
	} catch {
		return undefined;
	}
}

const launchd = {
	async install(
		input: HubServiceInstallInput,
		config: HubServiceConfig,
		paths: { serviceDir: string; runtimePath: string },
	): Promise<void> {
		if (input.autoStart) {
			throw new Error(
				"On macOS the hub service starts at login; starting before anyone logs in (a LaunchDaemon) is not offered yet. Install without --auto.",
			);
		}
		const logPath = join(paths.serviceDir, "service.log");
		const plistPath = launchdPlistPath();
		mkdirSync(dirname(plistPath), { recursive: true });
		await run("launchctl", ["bootout", launchdTarget()]);
		writeFileSync(plistPath, buildLaunchdPlist(config, logPath));
		await must("launchctl", ["bootstrap", `gui/${userInfo().uid}`, plistPath]);
		await run("launchctl", ["enable", launchdTarget()]);
		input.log(
			`${LAUNCHD_LABEL} runs ${paths.runtimePath} as ${config.user}, from login. Its log: ${logPath}`,
		);
	},
	async uninstall(configPath: string): Promise<string> {
		const plistPath = launchdPlistPath();
		if (!existsSync(plistPath)) {
			throw new Error(`The service is not installed (${plistPath}).`);
		}
		await runStopCommands(readConfig(configPath));
		await run("launchctl", ["bootout", launchdTarget()]);
		rmSync(plistPath, { force: true });
		return `Removed ${LAUNCHD_LABEL}.`;
	},
	async control(
		verb: "start" | "stop" | "status",
		configPath: string,
	): Promise<string> {
		const plistPath = launchdPlistPath();
		if (!existsSync(plistPath)) {
			throw new Error(
				`${LAUNCHD_LABEL} is not installed; \`cline hub service install\` installs it.`,
			);
		}
		if (verb === "status") {
			const print = await run("launchctl", ["print", launchdTarget()]);
			return `${LAUNCHD_LABEL}: ${print.code === 0 ? parseLaunchctlPrint(print.stdout).state : "not loaded"}`;
		}
		if (verb === "stop") {
			// Drain and stop the hub; a clean exit is not restarted (KeepAlive).
			await runStopCommands(readConfig(configPath));
			return `${LAUNCHD_LABEL}: stopped`;
		}
		const loaded = (await run("launchctl", ["print", launchdTarget()])).code;
		if (loaded !== 0) {
			await must("launchctl", [
				"bootstrap",
				`gui/${userInfo().uid}`,
				plistPath,
			]);
		} else {
			await must("launchctl", ["kickstart", launchdTarget()]);
		}
		return `${LAUNCHD_LABEL}: started`;
	},
	async describe(serviceDir: string): Promise<HubServiceDescription> {
		if (!existsSync(launchdPlistPath())) {
			return { installed: false, state: "stopped" };
		}
		const print = await run("launchctl", ["print", launchdTarget()]);
		const log = join(serviceDir, "service.log");
		return {
			installed: true,
			...(print.code === 0
				? parseLaunchctlPrint(print.stdout)
				: { state: "stopped" as const }),
			startType: "manual",
			log,
			logTail: tail(log),
		};
	},
	async setAutostart(on: boolean): Promise<string> {
		if (on) {
			throw new Error(
				"On macOS the hub service starts at login; starting at boot is not offered yet.",
			);
		}
		return `${LAUNCHD_LABEL} starts when you log in.`;
	},
};

// ---------------------------------------------------------------------------

export type UnixServiceBackend = {
	install(
		input: HubServiceInstallInput,
		config: HubServiceConfig,
		paths: { serviceDir: string; runtimePath: string },
	): Promise<void>;
	uninstall(configPath: string): Promise<string>;
	control(
		verb: "start" | "stop" | "status",
		configPath: string,
	): Promise<string>;
	describe(serviceDir: string): Promise<HubServiceDescription>;
	setAutostart(on: boolean): Promise<string>;
};

export function unixServiceBackend(
	platform: NodeJS.Platform = process.platform,
): UnixServiceBackend | undefined {
	if (platform === "linux") return systemd;
	if (platform === "darwin") return launchd;
	return undefined;
}

/** Stages the CLI for a Unix service (no host executable there). */
export function stageUnixRuntime(cliPath: string, runtimePath: string): void {
	stageExecutable(cliPath, runtimePath);
}
