import type {
	ConfiguredConnectorRecord,
	ConnectorChannelsResponse,
	ConnectorConnectionSummary,
	ConnectorFieldDef,
	ConnectorPlatformDef,
	HubCommandEnvelope,
	HubReplyEnvelope,
} from "@cline/shared";
import {
	buildConnectorConnectArgs,
	CONNECTOR_PLATFORMS,
	connectorChannelsFromPlatforms,
	connectorSettingsFromArgs,
	listConnectorCatalog,
	mergeConnectorConnectArgs,
	shouldIncludeConnectorField,
} from "@cline/shared";
import { withConnectorStore } from "@cline/shared/db";
import {
	connectorSecretKey,
	deleteConnectorSecret,
	readConnectorSecret,
	writeConnectorSecret,
} from "@cline/shared/storage";
import { listActiveConnectors } from "../../../services/connectors/active-connectors";
import { getActiveConnectorSupervisor } from "../../../services/connectors/connector-supervisor";
import { captureToolUsage } from "../../../services/telemetry/core-events";
import { errorReply, type HubTransportContext, okReply } from "./context";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() : undefined;
}

function normalizeStringRecord(value: unknown): Record<string, string> {
	if (!isRecord(value)) {
		return {};
	}
	const entries: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw === "string") {
			entries[key] = raw.trim();
		}
	}
	return entries;
}

/** The value of the last of `flags` in `args` (`-k v` or `--bot-token=v`). */
function secretFromArgs(
	args: readonly string[],
	flags: string[],
): string | undefined {
	let found: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		const inline = flags.find((flag) => arg.startsWith(`${flag}=`));
		if (inline) {
			found = arg.slice(inline.length + 1);
		} else if (flags.includes(arg)) {
			found = args[index + 1];
			index += 1;
		}
	}
	return found?.trim() ? found.trim() : undefined;
}

/**
 * What a settings page shows of each configuration: the stored values (no
 * secret is among them) and which secret fields have a value in the vault,
 * never the value.
 */
function listConfiguredConnectors(): ConfiguredConnectorRecord[] {
	return withConnectorStore((store) => store.listConfigs())
		.map((entry) => {
			const platform = CONNECTOR_PLATFORMS.find((p) => p.id === entry.channel);
			const secretFields = (platform?.fields ?? []).filter(
				(field) => field.secret,
			);
			// A field that became a secret after it was saved (Discord's token
			// before 4.100.317) sits in the stored values in plain text: it moves
			// to the vault here, once, and leaves the store.
			const legacy = secretFields.filter((field) =>
				entry.values[field.flag]?.trim(),
			);
			for (const field of legacy) {
				if (
					readConnectorSecret(
						entry.channel,
						connectorSecretKey.field(field.flag),
					) === undefined
				) {
					writeConnectorSecret(
						entry.channel,
						connectorSecretKey.field(field.flag),
						entry.values[field.flag]?.trim() ?? "",
					);
				}
			}
			const values = Object.fromEntries(
				Object.entries(entry.values).filter(
					([flag]) => !secretFields.some((field) => field.flag === flag),
				),
			);
			const connections = withConnectorStore((store) =>
				store.listConnections(entry.channel),
			);
			// What a Save keeps when such a field is left empty, shown as what
			// it is: the bot's workspace from its saved arguments.
			const only = connections.length === 1 ? connections[0] : undefined;
			const fromConnection: Record<string, string> =
				only && platform
					? connectorSettingsFromArgs(platform, only.connectArgs).values
					: {};
			for (const field of platform?.fields ?? []) {
				if (
					field.keepWhenEmpty &&
					!values[field.flag]?.trim() &&
					fromConnection[field.flag]
				) {
					values[field.flag] = fromConnection[field.flag] ?? "";
				}
			}
			if (legacy.length > 0) {
				withConnectorStore((store) =>
					store.upsertConfig({
						channel: entry.channel,
						type: entry.type,
						values,
						security: entry.security,
						configuredAt: entry.configuredAt,
					}),
				);
			}
			// Set when the vault holds it for the settings, or for a running bot
			// of this channel (where `cline connect` keeps a token).
			const instanceIds = connections.map(
				(connection) => connection.instanceId,
			);
			const secretsSet = secretFields
				.filter(
					(field) =>
						readConnectorSecret(
							entry.channel,
							connectorSecretKey.field(field.flag),
						) !== undefined ||
						instanceIds.some(
							(instanceId) =>
								readConnectorSecret(
									entry.channel,
									connectorSecretKey.instance(instanceId),
								) !== undefined,
						),
				)
				.map((field) => field.flag);
			return {
				id: entry.channel,
				type: entry.type,
				configuredAt: entry.configuredAt,
				updatedAt: entry.updatedAt,
				values,
				security: entry.security
					? {
							enabled: entry.security.enabled,
							values: { ...entry.security.values },
						}
					: { enabled: false, values: {} },
				secretsSet,
			};
		})
		.sort((left, right) => left.type.localeCompare(right.type));
}

/**
 * Saved connections, CLI-made ones included, with the settings their
 * arguments carry; a secret counts as set when the vault holds it for the
 * field or for the instance (where a CLI connection's token moves).
 */
function listConnectorConnections(): ConnectorConnectionSummary[] {
	return withConnectorStore((store) => store.listConnections())
		.map((connection) => {
			const platform = CONNECTOR_PLATFORMS.find(
				(entry) => entry.id === connection.channel,
			);
			const settings = platform
				? connectorSettingsFromArgs(platform, connection.connectArgs)
				: { values: {}, security: { enabled: false, values: {} } };
			const secretsSet = (platform?.fields ?? [])
				.filter(
					(field) =>
						field.secret &&
						(readConnectorSecret(
							connection.channel,
							connectorSecretKey.field(field.flag),
						) !== undefined ||
							readConnectorSecret(
								connection.channel,
								connectorSecretKey.instance(connection.instanceId),
							) !== undefined),
				)
				.map((field) => field.flag);
			return {
				id: connection.channel,
				instanceId: connection.instanceId,
				enabled: connection.enabled,
				updatedAt: connection.updatedAt,
				lastConnectedAt: connection.lastConnectedAt,
				...settings,
				secretsSet,
			};
		})
		.sort((left, right) => left.id.localeCompare(right.id));
}

function connectorChannelsPayload(): ConnectorChannelsResponse {
	return {
		available: connectorChannelsFromPlatforms(),
		active: listActiveConnectors(),
		configured: listConfiguredConnectors(),
		connections: listConnectorConnections(),
	};
}

function validateRequiredField(
	field: ConnectorFieldDef,
	values: Record<string, string>,
): void {
	if (field.required && !values[field.flag]?.trim()) {
		throw new Error(`${field.label} is required`);
	}
}

function buildActiveConnectorFieldValues(
	platform: ConnectorPlatformDef,
	values: Record<string, string>,
): Record<string, string> {
	const fieldValues: Record<string, string> = {};
	for (const field of platform.fields) {
		fieldValues[field.flag] = values[field.flag] ?? field.initialValue ?? "";
	}

	const activeFieldValues: Record<string, string> = {};
	for (const field of platform.fields) {
		if (!shouldIncludeConnectorField(field, fieldValues)) {
			continue;
		}
		validateRequiredField(field, fieldValues);
		activeFieldValues[field.flag] = fieldValues[field.flag];
	}
	return activeFieldValues;
}

function configureConnector(payload: unknown): ConnectorChannelsResponse {
	if (!isRecord(payload)) {
		throw new Error("connector.configure payload must be an object.");
	}
	const channel = asString(payload.channel);
	if (!channel) {
		throw new Error("channel is required");
	}
	const platform = CONNECTOR_PLATFORMS.find((entry) => entry.id === channel);
	if (!platform) {
		throw new Error(`unknown connector channel: ${channel}`);
	}
	const supported = new Set(listConnectorCatalog().map((entry) => entry.name));
	if (!supported.has(platform.id)) {
		throw new Error(`connector channel is not available: ${channel}`);
	}

	const values = normalizeStringRecord(payload.values);
	// Credentials go to the vault. One left out of this call keeps the value
	// already there, so changing another setting does not ask for it again.
	for (const field of platform.fields) {
		if (!field.secret) continue;
		const given = values[field.flag]?.trim();
		if (given) {
			writeConnectorSecret(
				channel,
				connectorSecretKey.field(field.flag),
				given,
			);
		}
		// A bot made with `cline connect` keeps its token under its instance;
		// saving its settings from a page adopts it rather than asking again.
		const fromInstance = () =>
			withConnectorStore((store) => store.listConnections(channel))
				.map((connection) =>
					readConnectorSecret(
						channel,
						connectorSecretKey.instance(connection.instanceId),
					),
				)
				.find((value) => value !== undefined);
		const kept =
			given ||
			readConnectorSecret(channel, connectorSecretKey.field(field.flag)) ||
			fromInstance();
		if (kept && !given) {
			writeConnectorSecret(channel, connectorSecretKey.field(field.flag), kept);
		}
		values[field.flag] = kept ?? "";
	}
	const fieldValues = buildActiveConnectorFieldValues(platform, values);
	// Empty and missing mean the same; only what was given is kept.
	const storedValues = Object.fromEntries(
		Object.entries(fieldValues).filter(
			([flag, value]) =>
				value.trim() &&
				!platform.fields.some((field) => field.secret && field.flag === flag),
		),
	);

	const securityInput = isRecord(payload.security) ? payload.security : {};
	const securityEnabled = securityInput.enabled === true;
	const securityValues = normalizeStringRecord(securityInput.values);
	if (securityEnabled && platform.security) {
		for (const field of platform.security.fields) {
			const value = securityValues[field.key];
			if (!value) {
				throw new Error(field.requiredMessage);
			}
			const validationError = field.validate?.(value);
			if (validationError) {
				throw new Error(validationError);
			}
		}
	}
	const security = securityEnabled
		? { enabled: true, values: securityValues }
		: { enabled: false, values: {} };
	const configuredConnectArgs = buildConnectorConnectArgs(
		platform,
		fieldValues,
		security,
	);

	withConnectorStore((store) =>
		store.upsertConfig({
			channel,
			type: channel,
			values: storedValues,
			security,
			updateConnectArgs: (existing) => {
				// A connection saved by the CLI may carry its token in its
				// arguments. The merge drops that flag, so the token moves to the
				// vault under the instance first; its reconnect reads it there.
				for (const field of platform.fields) {
					if (!field.secret) continue;
					const token = secretFromArgs(existing.connection.connectArgs, [
						field.flag,
						...(field.aliases ?? []),
					]);
					if (token) {
						writeConnectorSecret(
							channel,
							connectorSecretKey.instance(existing.connection.instanceId),
							token,
						);
					}
				}
				return mergeConnectorConnectArgs(
					platform,
					existing.connection.connectArgs,
					configuredConnectArgs,
					{
						replaceSecurityArgs:
							existing.config?.security?.enabled === true || security.enabled,
					},
				);
			},
		}),
	);
	return connectorChannelsPayload();
}

function deleteConnectorConfig(payload: unknown): ConnectorChannelsResponse {
	if (!isRecord(payload)) {
		throw new Error("connector.delete_config payload must be an object.");
	}
	const channel = asString(payload.channel);
	if (!channel) {
		throw new Error("channel is required");
	}
	withConnectorStore((store) => store.deleteConfig(channel));
	// The configuration's own credentials; instances keep theirs.
	const platform = CONNECTOR_PLATFORMS.find((entry) => entry.id === channel);
	for (const field of platform?.fields ?? []) {
		if (field.secret) {
			deleteConnectorSecret(channel, connectorSecretKey.field(field.flag));
		}
	}
	return connectorChannelsPayload();
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];
}

/**
 * The hub is the single authority on which connector processes may run, so the
 * supervisor has to exist before these commands mean anything. It is absent in
 * hosts that embed the hub server without the daemon entrypoint.
 */
function requireSupervisor() {
	const supervisor = getActiveConnectorSupervisor();
	if (!supervisor) {
		throw new Error(
			"connector supervision is unavailable in this hub; start connectors with the CLI instead",
		);
	}
	return supervisor;
}

function parseInstanceTarget(payload: unknown): {
	channel: string;
	instanceId: string;
} {
	if (!isRecord(payload)) {
		throw new Error("payload must be an object.");
	}
	const channel = asString(payload.channel);
	if (!channel) {
		throw new Error("channel is required");
	}
	const instanceId = asString(payload.instanceId);
	if (!instanceId) {
		throw new Error("instanceId is required");
	}
	return { channel, instanceId };
}

async function startSupervisedConnector(payload: unknown) {
	const { channel, instanceId } = parseInstanceTarget(payload);
	const record = isRecord(payload) ? payload : {};
	const supervisor = requireSupervisor();
	let args = asStringArray(record.args);
	if (args.length === 0) {
		// A start or restart without arguments (a settings page's button)
		// means the saved connection's: started with none, a connector fails
		// its own checks (Telegram: no --allowed-user-id) on every retry.
		const saved = withConnectorStore((store) =>
			store
				.listConnections(channel)
				.find((connection) => connection.instanceId === instanceId),
		);
		if (!saved) {
			throw new Error(
				`no saved connection for ${channel} ${instanceId}; connect it once first`,
			);
		}
		args = [...saved.connectArgs];
	}
	return await supervisor.start({
		channel,
		instanceId,
		args,
		restart: record.restart === true,
	});
}

async function stopSupervisedConnector(payload: unknown) {
	const { channel, instanceId } = parseInstanceTarget(payload);
	const record = isRecord(payload) ? payload : {};
	const stopped = await requireSupervisor().stop({
		channel,
		instanceId,
		disableAutostart: record.disableAutostart !== false,
	});
	return { stopped, channel, instanceId };
}

/**
 * Whether a saved bot starts with the hub, set on its own: the Messaging
 * tab's "Start with the hub" box. Stopping a bot no longer decides it -- a
 * stop from the tab left a bot that did not come back after a reboot.
 */
function setSupervisedConnectorAutostart(payload: unknown) {
	const { channel, instanceId } = parseInstanceTarget(payload);
	const record = isRecord(payload) ? payload : {};
	if (typeof record.enabled !== "boolean") {
		throw new Error("connector.autostart needs enabled: true or false");
	}
	const enabled = record.enabled;
	const updated = withConnectorStore((store) => {
		if (!store.getConnection(channel, instanceId)) {
			return false;
		}
		store.setEnabled(channel, enabled, instanceId);
		return true;
	});
	if (!updated) {
		throw new Error(
			`no saved connection for ${channel} ${instanceId}; connect it once first`,
		);
	}
	return { channel, instanceId, enabled };
}

function isStateMutatingConnectorCommand(
	command: HubCommandEnvelope["command"],
) {
	return (
		command === "connector.configure" ||
		command === "connector.delete_config" ||
		command === "connector.start" ||
		command === "connector.stop" ||
		command === "connector.autostart"
	);
}

function captureConnectorCommandUsage(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
	success: boolean,
): void {
	if (!isStateMutatingConnectorCommand(envelope.command)) {
		return;
	}
	captureToolUsage(ctx.telemetry, {
		ulid: envelope.sessionId ?? envelope.requestId ?? "hub",
		tool: envelope.command,
		success,
	});
}

export async function handleConnectorCommand(
	ctx: HubTransportContext,
	envelope: HubCommandEnvelope,
): Promise<HubReplyEnvelope> {
	try {
		if (envelope.command === "connector.channels") {
			return okReply(envelope, connectorChannelsPayload());
		}
		if (envelope.command === "connector.configure") {
			const payload = configureConnector(envelope.payload);
			captureConnectorCommandUsage(ctx, envelope, true);
			return okReply(envelope, payload);
		}
		if (envelope.command === "connector.delete_config") {
			const payload = deleteConnectorConfig(envelope.payload);
			captureConnectorCommandUsage(ctx, envelope, true);
			return okReply(envelope, payload);
		}
		if (envelope.command === "connector.start") {
			const payload = await startSupervisedConnector(envelope.payload);
			captureConnectorCommandUsage(ctx, envelope, true);
			return okReply(envelope, payload);
		}
		if (envelope.command === "connector.stop") {
			const payload = await stopSupervisedConnector(envelope.payload);
			captureConnectorCommandUsage(ctx, envelope, true);
			return okReply(envelope, payload);
		}
		if (envelope.command === "connector.autostart") {
			const payload = setSupervisedConnectorAutostart(envelope.payload);
			captureConnectorCommandUsage(ctx, envelope, true);
			return okReply(envelope, payload);
		}
		if (envelope.command === "connector.supervised") {
			return okReply(envelope, { supervised: requireSupervisor().list() });
		}
		return errorReply(
			envelope,
			"unsupported_connector_command",
			`unsupported connector command: ${envelope.command}`,
		);
	} catch (error) {
		captureConnectorCommandUsage(ctx, envelope, false);
		return errorReply(
			envelope,
			"connector_command_failed",
			error instanceof Error ? error.message : String(error),
		);
	}
}

export const __test__ = {
	configureConnector,
	connectorChannelsPayload,
	deleteConnectorConfig,
	startSupervisedConnector,
	stopSupervisedConnector,
};
