import {
	clearHubDiscovery,
	ensureDetachedHubServer,
	localHubHasNoActiveSessions,
	probeHubServer,
	readHubDiscovery,
	requestHubDrain,
	resolveProductionHubOwnerContext,
	resolveSharedHubOwnerContext,
	stopLocalHubServerGracefully,
} from "@cline/core";
import { formatUptime, resolveClineBuildEnv } from "@cline/shared";
import { resolveClineDataDir } from "@cline/shared/storage";
import { Command, InvalidArgumentError } from "commander";
import { version as cliVersion } from "../../package.json";
import { resolveCliLaunchSpec } from "../utils/internal-launch";
import { createDashboardCommand } from "./dashboard-command";
import {
	controlHubService,
	describeHubService,
	installHubService,
	setHubServiceAutostart,
	uninstallHubService,
} from "./hub-service";

interface HubCommandIo {
	writeln: (text?: string) => void;
	writeErr: (text: string) => void;
}

interface HubOptions {
	cwd: string;
	host?: string;
	port?: number;
	pathname?: string;
}

function addHubOptions(command: Command, defaultCwd?: string): Command {
	return command
		.option("--cwd <path>", "Workspace root", defaultCwd)
		.option("--host <host>", "Hub host")
		.option("--port <port>", "Hub port", (value) => Number.parseInt(value, 10))
		.option("--pathname <path>", "Hub websocket path");
}

async function stopHubServer(_workspaceRoot: string): Promise<boolean> {
	const owner = resolveCliHubOwnerContext();
	const discovery = await readHubDiscovery(owner.discoveryPath);
	if (await stopLocalHubServerGracefully(owner)) {
		await clearHubDiscovery(owner.discoveryPath);
		return true;
	}
	const pid = discovery?.pid;
	if (pid) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// best effort
		}
	}
	await clearHubDiscovery(owner.discoveryPath);
	return !!pid;
}

function formatHubUptimeFromStartedAt(
	startedAt: string | undefined,
): string | undefined {
	if (!startedAt) {
		return undefined;
	}
	const timestamp = Date.parse(startedAt);
	if (Number.isNaN(timestamp)) {
		return undefined;
	}
	return formatUptime(Date.now() - timestamp);
}

function resolveCliHubOwnerContext() {
	return resolveClineBuildEnv() === "production"
		? resolveProductionHubOwnerContext()
		: resolveSharedHubOwnerContext();
}

function parseWaitSeconds(value: string): number {
	const parsed = Number.parseInt(value, 10);
	if (Number.isNaN(parsed) || parsed < 0) {
		throw new InvalidArgumentError(
			"--wait requires a non-negative number of seconds.",
		);
	}
	return parsed;
}

export function createHubCommand(
	io: HubCommandIo,
	setExitCode: (code: number) => void,
): Command {
	let actionExitCode = 0;
	const fail = () => {
		actionExitCode = 1;
	};
	const action =
		<T extends unknown[]>(fn: (...args: T) => Promise<void>) =>
		async (...args: T) => {
			try {
				await fn(...args);
			} catch (error) {
				io.writeErr(error instanceof Error ? error.message : String(error));
				fail();
			}
		};

	const hub = new Command("hub")
		.description("Manage the local hub daemon")
		.exitOverride()
		// Subcommands may use the same flag names for different services.
		.enablePositionalOptions()
		.hook("postAction", () => {
			setExitCode(actionExitCode);
		});
	addHubOptions(hub, process.cwd());
	const resolveOptions = (options: Partial<HubOptions>): HubOptions => ({
		...hub.opts<HubOptions>(),
		...options,
	});

	hub.command("ensure").action(
		action(async (options: Partial<HubOptions>) => {
			const opts = resolveOptions(options);
			const { url } = await ensureDetachedHubServer(opts.cwd, {
				host: opts.host,
				port: opts.port,
				pathname: opts.pathname,
			});
			io.writeln(url);
		}),
	);

	hub.command("start").action(
		action(async (options: Partial<HubOptions>) => {
			const opts = resolveOptions(options);
			const { url } = await ensureDetachedHubServer(opts.cwd, {
				host: opts.host,
				port: opts.port,
				pathname: opts.pathname,
			});
			io.writeln(url);
		}),
	);

	hub.command("status").action(
		action(async () => {
			const owner = resolveCliHubOwnerContext();
			const discovery = await readHubDiscovery(owner.discoveryPath);
			const health = discovery?.url
				? await probeHubServer(discovery.url, {
						authToken: discovery.authToken,
					})
				: undefined;
			const uptime = formatHubUptimeFromStartedAt(health?.startedAt);
			io.writeln(
				JSON.stringify({
					running: !!health?.url,
					url: health?.url,
					pid: health?.pid,
					startedAt: health?.startedAt,
					uptime,
					cliVersion,
					coreVersion: health?.coreVersion ?? discovery?.coreVersion,
				}),
			);
		}),
	);

	hub.command("stop").action(
		action(async (options: Partial<HubOptions>) => {
			const opts = resolveOptions(options);
			const stopped = await stopHubServer(opts.cwd);
			io.writeln(JSON.stringify({ stopped }));
		}),
	);

	hub
		.command("drain")
		.description("Refuse new mutating work while accepted runs finish")
		.option("--reason <text>", "Why the hub is draining")
		.option("--off", "Lift the drain and accept new mutating work again")
		.action(
			action(async (cmdOptions: { reason?: string; off?: boolean }) => {
				const owner = resolveCliHubOwnerContext();
				const discovery = await readHubDiscovery(owner.discoveryPath);
				if (!discovery?.url) {
					io.writeErr("No hub is running.");
					fail();
					return;
				}
				const draining = cmdOptions.off !== true;
				const ok = await requestHubDrain(
					discovery.url,
					discovery.authToken,
					cmdOptions.reason ??
						(draining ? "cline hub drain" : "cline hub drain --off"),
					{ off: !draining },
				);
				if (!ok) {
					io.writeErr(
						draining
							? "Hub drain request failed."
							: "Hub un-drain request failed.",
					);
					fail();
					return;
				}
				io.writeln(JSON.stringify({ draining, url: discovery.url }));
			}),
		);

	hub
		.command("upgrade")
		.description(
			"Drain the hub and restart it; does not wait for --zen or scheduled tasks",
		)
		.option(
			"--wait <seconds>",
			"How long to wait for the hub to go idle",
			parseWaitSeconds,
			120,
		)
		.action(
			action(async (cmdOptions: Partial<HubOptions> & { wait: number }) => {
				const opts = resolveOptions(cmdOptions);
				const owner = resolveCliHubOwnerContext();
				const discovery = await readHubDiscovery(owner.discoveryPath);
				if (discovery?.url) {
					const drained = await requestHubDrain(
						discovery.url,
						discovery.authToken,
						"cline hub upgrade",
					).catch(() => false);
					// An aborted upgrade must hand the hub back: leaving it
					// draining refuses all new mutating work until a restart.
					const undrain = async (): Promise<void> => {
						if (!drained) {
							return;
						}
						await requestHubDrain(
							discovery.url,
							discovery.authToken,
							"cline hub upgrade aborted",
							{ off: true },
						).catch(() => false);
					};
					try {
						const deadline = Date.now() + cmdOptions.wait * 1_000;
						let idle = false;
						// Check at least once so --wait 0 still observes an idle hub.
						for (;;) {
							idle = await localHubHasNoActiveSessions(
								discovery.url,
								discovery.authToken,
							).catch(() => true);
							if (idle || Date.now() >= deadline) {
								break;
							}
							await new Promise((resolve) => setTimeout(resolve, 1_000));
						}
						if (!idle) {
							await undrain();
							io.writeErr(
								"Hub is still serving sessions after the wait window; not replacing it. Re-run with a longer --wait, or finish the sessions first.",
							);
							fail();
							return;
						}
						await stopHubServer(opts.cwd);
					} catch (error) {
						await undrain();
						throw error;
					}
				}
				const { url } = await ensureDetachedHubServer(opts.cwd, {
					host: opts.host,
					port: opts.port,
					pathname: opts.pathname,
				});
				io.writeln(JSON.stringify({ upgraded: true, url }));
			}),
		);

	// Keep daemon options accepted before or after existing subcommands.
	for (const command of hub.commands) {
		addHubOptions(command);
	}

	const service = new Command("service")
		.description(
			"Run the hub as an OS service: up at boot, as you, with no window open",
		)
		.exitOverride();
	service
		.command("install")
		.description("Register the service (asks once for administrator rights)")
		.option("--auto", "Start at boot, before anyone logs on")
		.option("--host <path>", "The service host executable to stage")
		.option("--cwd <path>", "The hub's working folder (default: your home)")
		.action(
			action(async (opts: { auto?: boolean; host?: string; cwd?: string }) => {
				const spec = resolveCliLaunchSpec();
				if (spec?.mode !== "compiled") {
					throw new Error(
						"Install the service from the compiled cline executable, not a source checkout.",
					);
				}
				await installHubService({
					dataDir: resolveClineDataDir(),
					version: cliVersion,
					cliPath: spec.launcher,
					hostSource: opts.host,
					cwd: opts.cwd,
					autoStart: opts.auto === true,
					stopDetachedHub: () => stopHubServer(process.cwd()),
					log: (line) => io.writeln(line),
				});
			}),
		);
	service
		.command("uninstall")
		.description("Remove the service (asks once for administrator rights)")
		.action(
			action(async () => {
				io.writeln(await uninstallHubService(resolveClineDataDir()));
			}),
		);
	for (const verb of ["start", "stop"] as const) {
		service
			.command(verb)
			.description(`${verb[0]?.toUpperCase()}${verb.slice(1)} the service`)
			.action(
				action(async () => {
					io.writeln(await controlHubService(resolveClineDataDir(), verb));
				}),
			);
	}
	service
		.command("restart")
		.description("Stop the service (draining the hub), then start it")
		.action(
			action(async () => {
				const dataDir = resolveClineDataDir();
				io.writeln(await controlHubService(dataDir, "stop"));
				io.writeln(await controlHubService(dataDir, "start"));
			}),
		);
	service
		.command("status")
		.description("Show the service's state")
		.option(
			"--json",
			"Installed, state, start type, last exit and log tail as JSON",
		)
		.action(
			action(async (opts: { json?: boolean }) => {
				const dataDir = resolveClineDataDir();
				if (opts.json) {
					io.writeln(JSON.stringify(await describeHubService(dataDir)));
					return;
				}
				io.writeln(await controlHubService(dataDir, "status"));
			}),
		);
	service
		.command("autostart <on|off>")
		.description(
			"Start the service at boot, or only when asked (asks for administrator rights)",
		)
		.action(
			action(async (value: string) => {
				if (value !== "on" && value !== "off") {
					throw new Error("autostart takes on or off");
				}
				io.writeln(await setHubServiceAutostart(value === "on"));
			}),
		);
	hub.addCommand(service);

	hub.addCommand(
		createDashboardCommand(io, (code) => {
			actionExitCode = code;
		}),
	);

	return hub;
}
