import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubCommandEnvelope } from "@cline/shared";
import {
	type ConnectorConfigRecord,
	type ConnectorConnectionRecord,
	withConnectorStore,
} from "@cline/shared/db";
import {
	connectorSecretKey,
	deleteConnectorSecret,
	readConnectorSecret,
	writeConnectorSecret,
} from "@cline/shared/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ConnectorSupervisor,
	setActiveConnectorSupervisor,
} from "../../../services/connectors/connector-supervisor";
import { __test__, handleConnectorCommand } from "./connector-handlers";
import type { HubTransportContext } from "./context";

describe("connector hub handlers", () => {
	const previousDataDir = process.env.CLINE_DATA_DIR;
	const tempRoots: string[] = [];

	afterEach(() => {
		process.env.CLINE_DATA_DIR = previousDataDir;
		for (const root of tempRoots.splice(0)) {
			rmSync(root, { recursive: true, force: true });
		}
	});

	function useTempDataDir(): string {
		const root = mkdtempSync(join(tmpdir(), "hub-connectors-"));
		tempRoots.push(root);
		process.env.CLINE_DATA_DIR = root;
		return root;
	}

	function createHubContext(
		telemetry = { capture: vi.fn() },
	): HubTransportContext {
		return {
			sessionSearch: { removeSession: vi.fn() } as never,
			clients: new Map(),
			sessionState: new Map(),
			pendingApprovals: new Map(),
			pendingCapabilityRequests: new Map(),
			suppressNextTerminalEventBySession: new Map(),
			activeRpcTurnCountBySession: new Map(),
			telemetry: telemetry as never,
			sessionHost: {} as never,
			publish: vi.fn(),
			buildEvent: vi.fn() as never,
			requestCapability: vi.fn() as never,
		};
	}

	function connectorCommand(
		command: HubCommandEnvelope["command"],
		payload?: Record<string, unknown>,
	): HubCommandEnvelope {
		return {
			version: "v1",
			requestId: `req-${command}`,
			command,
			payload,
		};
	}

	function readPersistedConnector(
		channel: string,
	): ConnectorConfigRecord | undefined {
		return withConnectorStore((store) => store.getConfig(channel));
	}

	function readPersistedConnectorValues(
		channel: string,
	): Record<string, string> {
		return readPersistedConnector(channel)?.values ?? {};
	}

	function readPersistedConnection(
		channel: string,
		instanceId: string,
	): ConnectorConnectionRecord | undefined {
		return withConnectorStore((store) =>
			store.getConnection(channel, instanceId),
		);
	}

	it("configures a connector through hub settings without starting it", () => {
		useTempDataDir();

		const response = __test__.configureConnector({
			channel: "telegram",
			values: { "-k": "123456:fake-token" },
			security: { enabled: true, values: { userId: "123456789" } },
		});

		expect(response.active).toEqual([]);
		expect(response.configured).toEqual([
			expect.objectContaining({ id: "telegram", type: "telegram" }),
		]);

		// The token is in the vault, never in the store's values.
		const persisted = readPersistedConnector("telegram");
		expect(persisted?.values["-k"]).toBeUndefined();
		expect(
			readConnectorSecret("telegram", connectorSecretKey.field("-k")),
		).toBe("123456:fake-token");
		expect(persisted?.security).toEqual({
			enabled: true,
			values: { userId: "123456789" },
		});
		expect(readPersistedConnection("telegram", "cline_bot")).toBeUndefined();
	});

	it("lists a configuration's settings and which secrets are set, never their value", () => {
		useTempDataDir();

		const response = __test__.configureConnector({
			channel: "telegram",
			values: { "-k": "123456:fake-token" },
			security: { enabled: true, values: { userId: "1,2" } },
		});

		const [entry] = response.configured;
		expect(entry?.secretsSet).toEqual(["-k"]);
		expect(entry?.values).toEqual({});
		expect(entry?.security).toEqual({
			enabled: true,
			values: { userId: "1,2" },
		});
		expect(JSON.stringify(response)).not.toContain("fake-token");
	});

	it("moves a token saved in plain text before it was a secret into the vault", () => {
		useTempDataDir();
		withConnectorStore((store) =>
			store.upsertConfig({
				channel: "discord",
				type: "discord",
				values: {
					"--application-id": "42",
					"--bot-token": "plain.fake.token",
					"--base-url": "http://example.com",
				},
				security: { enabled: true, values: { userId: "7" } },
			}),
		);

		const payload = __test__.connectorChannelsPayload();
		const [entry] = payload.configured;
		expect(entry?.secretsSet).toEqual(["--bot-token"]);
		expect(entry?.values).not.toHaveProperty("--bot-token");
		expect(JSON.stringify(payload)).not.toContain("plain.fake.token");
		expect(
			readConnectorSecret("discord", connectorSecretKey.field("--bot-token")),
		).toBe("plain.fake.token");
		expect(readPersistedConnector("discord")?.values).not.toHaveProperty(
			"--bot-token",
		);
	});

	it("counts a running bot's own token as saved for the settings", () => {
		useTempDataDir();
		__test__.configureConnector({
			channel: "telegram",
			values: { "-k": "123456:fake-token" },
			security: { enabled: true, values: { userId: "1" } },
		});
		withConnectorStore((store) =>
			store.recordConnected("telegram", "cline_bot", [
				"--allowed-user-id",
				"1",
			]),
		);
		writeConnectorSecret(
			"telegram",
			connectorSecretKey.instance("cline_bot"),
			"123456:kept-token",
		);
		// The settings' own copy gone (a vault from before it was kept there).
		deleteConnectorSecret("telegram", connectorSecretKey.field("-k"));
		const payload = __test__.connectorChannelsPayload();
		expect(payload.configured[0]?.secretsSet).toEqual(["-k"]);
	});

	it("does not surface CLI-only connections as dashboard configurations", () => {
		useTempDataDir();
		withConnectorStore((store) =>
			store.recordConnected("telegram", "cline_bot", [
				"-k",
				"123456:fake-token",
			]),
		);

		expect(__test__.connectorChannelsPayload().configured).toEqual([]);
		expect(readPersistedConnector("telegram")).toBeUndefined();
		expect(readPersistedConnection("telegram", "cline_bot")).toBeDefined();
	});

	it("lists a CLI connection with the settings its arguments carry, never a token", () => {
		useTempDataDir();
		withConnectorStore((store) =>
			store.recordConnected("telegram", "cline_bot", [
				"-k",
				"123456:fake-token",
				"--allowed-user-id",
				"1,2",
				"--cwd",
				"/work",
			]),
		);

		const payload = __test__.connectorChannelsPayload();
		expect(payload.configured).toEqual([]);
		expect(payload.connections).toEqual([
			expect.objectContaining({
				id: "telegram",
				instanceId: "cline_bot",
				enabled: true,
				// The workspace it runs in shows, so it can be seen and changed.
				values: { "--cwd": "/work" },
				security: { enabled: true, values: { userId: "1,2" } },
				secretsSet: [],
			}),
		]);
		expect(JSON.stringify(payload)).not.toContain("fake-token");
	});

	it("saving a CLI bot's settings adopts the token kept under its instance", () => {
		useTempDataDir();
		withConnectorStore((store) =>
			store.recordConnected("telegram", "cline_bot", [
				"--allowed-user-id",
				"1",
			]),
		);
		writeConnectorSecret(
			"telegram",
			connectorSecretKey.instance("cline_bot"),
			"123456:kept-token",
		);

		const response = __test__.configureConnector({
			channel: "telegram",
			values: {},
			security: { enabled: true, values: { userId: "1,2" } },
		});

		expect(response.configured[0]?.secretsSet).toEqual(["-k"]);
		expect(
			readConnectorSecret("telegram", connectorSecretKey.field("-k")),
		).toBe("123456:kept-token");
	});

	it("refreshes reconnect args when a configured credential changes", () => {
		useTempDataDir();
		withConnectorStore((store) => {
			store.recordConnected("telegram", "old_bot", [
				"--provider",
				"openrouter",
				"--bot-token",
				"123456:old-token",
				"--bot-username",
				"old_bot",
				"--cwd",
				"/workspace",
				"--no-tools",
				"--hook-command",
				"custom-hook",
			]);
			store.setEnabled("telegram", false);
		});

		__test__.configureConnector({
			channel: "telegram",
			values: { "-k": "123456:rotated-token" },
			security: { enabled: true, values: { userId: "987654321" } },
		});

		const persisted = readPersistedConnection("telegram", "old_bot");
		// Never a token in the arguments: the rotated one is the configured
		// secret, the old one moved from the arguments to the instance's entry.
		expect(persisted?.connectArgs).toEqual([
			"--provider",
			"openrouter",
			"--cwd",
			"/workspace",
			"--no-tools",
			"--allowed-user-id",
			"987654321",
		]);
		expect(persisted?.enabled).toBe(false);
		expect(
			readConnectorSecret("telegram", connectorSecretKey.field("-k")),
		).toBe("123456:rotated-token");
		expect(
			readConnectorSecret("telegram", connectorSecretKey.instance("old_bot")),
		).toBe("123456:old-token");
	});

	it("saves dashboard config without rewriting multiple persisted instances", () => {
		useTempDataDir();
		withConnectorStore((store) => {
			store.recordConnected("telegram", "first_bot", [
				"-k",
				"123456:first-token",
			]);
			store.recordConnected("telegram", "second_bot", [
				"-k",
				"123456:second-token",
			]);
		});

		const response = __test__.configureConnector({
			channel: "telegram",
			values: { "-k": "123456:dashboard-token" },
		});

		expect(response.configured).toEqual([
			expect.objectContaining({ id: "telegram", type: "telegram" }),
		]);
		expect(readPersistedConnectorValues("telegram")).toEqual({});
		expect(
			readConnectorSecret("telegram", connectorSecretKey.field("-k")),
		).toBe("123456:dashboard-token");
		expect(
			withConnectorStore((store) =>
				store
					.listConnections("telegram")
					.map((connection) => connection.connectArgs),
			),
		).toEqual([
			["-k", "123456:first-token"],
			["-k", "123456:second-token"],
		]);
	});

	it("validates security fields before persisting connector settings", () => {
		useTempDataDir();

		expect(() =>
			__test__.configureConnector({
				channel: "telegram",
				values: { "-k": "123456:fake-token" },
				security: { enabled: true, values: { userId: "not-a-number" } },
			}),
		).toThrow("Telegram user ID must contain digits only");
		expect(__test__.connectorChannelsPayload().configured).toEqual([]);
	});

	it("deletes a connector config from the store", () => {
		useTempDataDir();

		__test__.configureConnector({
			channel: "telegram",
			values: { "-k": "123456:fake-token" },
		});
		__test__.configureConnector({
			channel: "slack",
			values: {
				"--bot-token": "xoxb-token",
				"--base-url": "",
				"--app-token": "xapp-token",
			},
		});

		const deleteTelegram = __test__.deleteConnectorConfig({
			channel: "telegram",
		});
		expect(deleteTelegram.configured).toEqual([
			expect.objectContaining({ id: "slack", type: "slack" }),
		]);

		expect(readPersistedConnector("telegram")).toBeUndefined();
		expect(readPersistedConnector("slack")).toBeDefined();

		const deleteSlack = __test__.deleteConnectorConfig({ channel: "slack" });
		expect(deleteSlack.configured).toEqual([]);
		expect(readPersistedConnector("slack")).toBeUndefined();
	});

	it("preserves CLI reconnect state when dashboard config is deleted", () => {
		useTempDataDir();
		withConnectorStore((store) =>
			store.recordConnected("telegram", "cline_bot", [
				"-k",
				"123456:fake-token",
			]),
		);
		__test__.configureConnector({
			channel: "telegram",
			values: { "-k": "123456:fake-token" },
		});

		const response = __test__.deleteConnectorConfig({
			channel: "telegram",
		});

		expect(response.configured).toEqual([]);
		expect(readPersistedConnector("telegram")).toBeUndefined();
		// The CLI connection keeps reconnecting: its token moved from its
		// arguments to its own vault entry, which deleting the config leaves.
		expect(readPersistedConnection("telegram", "cline_bot")).toEqual(
			expect.objectContaining({ connectArgs: [], enabled: true }),
		);
		expect(
			readConnectorSecret("telegram", connectorSecretKey.instance("cline_bot")),
		).toBe("123456:fake-token");
		expect(
			readConnectorSecret("telegram", connectorSecretKey.field("-k")),
		).toBeUndefined();
	});

	it("validates only included conditional connector fields", () => {
		useTempDataDir();

		expect(() =>
			__test__.configureConnector({
				channel: "slack",
				values: {
					"--bot-token": "xoxb-token",
					"--base-url": "",
					"--app-token": "xapp-token",
				},
			}),
		).not.toThrow();

		expect(() =>
			__test__.configureConnector({
				channel: "slack",
				values: {
					"--bot-token": "xoxb-token",
					"--base-url": "https://example.com",
				},
			}),
		).toThrow("Signing secret is required");
	});

	it("persists only active Slack fields for the selected mode", () => {
		useTempDataDir();

		__test__.configureConnector({
			channel: "slack",
			values: {
				"--bot-token": "xoxb-token",
				"--base-url": "",
				"--app-token": "xapp-token",
				"--signing-secret": "stale-signing-secret",
			},
		});
		// An empty base URL (socket mode) is not stored; missing reads the same.
		expect(readPersistedConnectorValues("slack")).toEqual({
			"--bot-token": "xoxb-token",
			"--app-token": "xapp-token",
		});

		__test__.configureConnector({
			channel: "slack",
			values: {
				"--bot-token": "xoxb-token",
				"--base-url": "https://hooks.example.com",
				"--signing-secret": "signing-secret",
				"--app-token": "stale-app-token",
			},
		});
		expect(readPersistedConnectorValues("slack")).toEqual({
			"--bot-token": "xoxb-token",
			"--base-url": "https://hooks.example.com",
			"--signing-secret": "signing-secret",
		});
	});

	it("emits telemetry for state-mutating connector command outcomes", async () => {
		useTempDataDir();
		const telemetry = { capture: vi.fn() };
		const ctx = createHubContext(telemetry);

		await handleConnectorCommand(
			ctx,
			connectorCommand("connector.configure", {
				channel: "telegram",
				values: { "-k": "123456:fake-token" },
			}),
		);
		await handleConnectorCommand(
			ctx,
			connectorCommand("connector.delete_config", { channel: "telegram" }),
		);
		await handleConnectorCommand(
			ctx,
			connectorCommand("connector.configure", {
				channel: "telegram",
				values: {},
			}),
		);
		await handleConnectorCommand(ctx, connectorCommand("connector.channels"));

		expect(telemetry.capture).toHaveBeenCalledTimes(3);
		expect(telemetry.capture).toHaveBeenNthCalledWith(1, {
			event: "task.tool_used",
			properties: {
				ulid: "req-connector.configure",
				tool: "connector.configure",
				success: true,
			},
		});
		expect(telemetry.capture).toHaveBeenNthCalledWith(2, {
			event: "task.tool_used",
			properties: {
				ulid: "req-connector.delete_config",
				tool: "connector.delete_config",
				success: true,
			},
		});
		expect(telemetry.capture).toHaveBeenNthCalledWith(3, {
			event: "task.tool_used",
			properties: {
				ulid: "req-connector.configure",
				tool: "connector.configure",
				success: false,
			},
		});
	});
});

describe("supervised connector hub commands", () => {
	const savedDataDir = process.env.CLINE_DATA_DIR;
	const roots: string[] = [];
	function useTempDataDir(): string {
		const root = mkdtempSync(join(tmpdir(), "hub-supervised-"));
		roots.push(root);
		process.env.CLINE_DATA_DIR = root;
		return root;
	}
	afterEach(() => {
		process.env.CLINE_DATA_DIR = savedDataDir;
		for (const root of roots.splice(0)) {
			rmSync(root, { recursive: true, force: true });
		}
	});
	afterEach(() => {
		setActiveConnectorSupervisor(undefined);
		vi.clearAllMocks();
	});

	function createHubContext(): HubTransportContext {
		return {
			sessionSearch: { removeSession: vi.fn() } as never,
			clients: new Map(),
			sessionState: new Map(),
			pendingApprovals: new Map(),
			pendingCapabilityRequests: new Map(),
			suppressNextTerminalEventBySession: new Map(),
			activeRpcTurnCountBySession: new Map(),
			telemetry: { capture: vi.fn() } as never,
			sessionHost: {} as never,
			publish: vi.fn(),
			buildEvent: vi.fn() as never,
			requestCapability: vi.fn() as never,
		};
	}

	function connectorCommand(
		command: HubCommandEnvelope["command"],
		payload?: Record<string, unknown>,
	): HubCommandEnvelope {
		return {
			version: "v1",
			requestId: `req-${command}`,
			command,
			payload,
		};
	}

	function useSupervisor(): { started: unknown[]; stopped: unknown[] } {
		const started: unknown[] = [];
		const stopped: unknown[] = [];
		const supervisor = {
			start: async (request: unknown) => {
				started.push(request);
				return {
					started: true,
					record: {
						channel: "slack",
						instanceId: "cline-slack",
						state: "running",
						origin: "spawned",
						restarts: 0,
					},
				};
			},
			stop: async (request: unknown) => {
				stopped.push(request);
				return true;
			},
			list: () => [
				{
					channel: "slack",
					instanceId: "cline-slack",
					state: "running" as const,
					origin: "spawned" as const,
					restarts: 2,
				},
			],
		} as unknown as ConnectorSupervisor;
		setActiveConnectorSupervisor(supervisor);
		return { started, stopped };
	}

	it("starts a connector through the supervisor", async () => {
		const { started } = useSupervisor();

		const reply = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.start", {
				channel: "slack",
				instanceId: "cline-slack",
				args: ["--bot-token", "xoxb"],
			}),
		);

		expect(reply.ok).toBe(true);
		expect(started).toEqual([
			{
				channel: "slack",
				instanceId: "cline-slack",
				args: ["--bot-token", "xoxb"],
				restart: false,
			},
		]);
	});

	it("passes the restart intent through", async () => {
		const { started } = useSupervisor();

		await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.start", {
				channel: "slack",
				instanceId: "cline-slack",
				args: ["--bot-token", "xoxb"],
				restart: true,
			}),
		);

		expect((started[0] as { restart: boolean }).restart).toBe(true);
	});

	it("restarts with the saved connection's arguments when none are given", async () => {
		useTempDataDir();
		const { started } = useSupervisor();
		withConnectorStore((store) =>
			store.recordConnected("telegram", "cline_bot", [
				"--allowed-user-id",
				"1,2",
			]),
		);

		const reply = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.start", {
				channel: "telegram",
				instanceId: "cline_bot",
				restart: true,
			}),
		);

		expect(reply.ok).toBe(true);
		expect((started[0] as { args: string[] }).args).toEqual([
			"--allowed-user-id",
			"1,2",
		]);
	});

	it("refuses an argument-less start with no saved connection", async () => {
		useTempDataDir();
		useSupervisor();

		const reply = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.start", {
				channel: "telegram",
				instanceId: "nobody",
			}),
		);

		expect(reply.ok).toBe(false);
	});

	it("stops a connector and disables autostart by default", async () => {
		const { stopped } = useSupervisor();

		const reply = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.stop", {
				channel: "slack",
				instanceId: "cline-slack",
			}),
		);

		expect(reply.ok).toBe(true);
		expect(stopped).toEqual([
			{ channel: "slack", instanceId: "cline-slack", disableAutostart: true },
		]);
	});

	it("keeps autostart when the caller asks it to", async () => {
		const { stopped } = useSupervisor();

		await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.stop", {
				channel: "slack",
				instanceId: "cline-slack",
				disableAutostart: false,
			}),
		);

		expect((stopped[0] as { disableAutostart: boolean }).disableAutostart).toBe(
			false,
		);
	});

	it("sets whether a saved bot starts with the hub, on its own", async () => {
		useTempDataDir();
		withConnectorStore((store) =>
			store.recordConnected("telegram", "cline_bot", [
				"--allowed-user-id",
				"1",
			]),
		);
		const enabled = () =>
			withConnectorStore((store) =>
				store.getConnection("telegram", "cline_bot"),
			)?.enabled;

		const off = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.autostart", {
				channel: "telegram",
				instanceId: "cline_bot",
				enabled: false,
			}),
		);
		expect(off.ok).toBe(true);
		expect(enabled()).toBe(false);

		await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.autostart", {
				channel: "telegram",
				instanceId: "cline_bot",
				enabled: true,
			}),
		);
		expect(enabled()).toBe(true);
	});

	it("refuses autostart for a bot never connected, or with no answer", async () => {
		useTempDataDir();
		const missing = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.autostart", {
				channel: "telegram",
				instanceId: "nobody",
				enabled: true,
			}),
		);
		expect(missing.ok).toBe(false);
		expect(missing.error?.message).toContain("connect it once first");

		const vague = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.autostart", {
				channel: "telegram",
				instanceId: "nobody",
			}),
		);
		expect(vague.ok).toBe(false);
	});

	it("lists supervised connectors", async () => {
		useSupervisor();

		const reply = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.supervised"),
		);

		expect(reply.ok).toBe(true);
		expect(
			(reply.payload as { supervised: Array<{ restarts: number }> }).supervised,
		).toEqual([
			{
				channel: "slack",
				instanceId: "cline-slack",
				state: "running",
				origin: "spawned",
				restarts: 2,
			},
		]);
	});

	it("rejects a start with no instance id", async () => {
		useSupervisor();

		const reply = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.start", { channel: "slack" }),
		);

		expect(reply.ok).toBe(false);
		expect(reply.error?.message).toContain("instanceId is required");
	});

	it("reports clearly when the hub has no supervisor", async () => {
		const reply = await handleConnectorCommand(
			createHubContext(),
			connectorCommand("connector.start", {
				channel: "slack",
				instanceId: "cline-slack",
			}),
		);

		expect(reply.ok).toBe(false);
		expect(reply.error?.message).toContain(
			"connector supervision is unavailable",
		);
	});
});
