/**
 * The credentials in an MCP server's entry: the headers of a server reached
 * over the network, or the environment of one Cerebriline starts itself.
 *
 * The webview is shown each server's entry, to read its URL, its timeout and
 * its OAuth client id. It used to be shown the whole entry, so every API key
 * in a header or an environment variable, the OAuth client secret and the
 * stored sign-in tokens were in the webview's state as plain text. They are
 * replaced here before the entry leaves the extension: a value becomes
 * `MCP_REDACTED_VALUE`, and the sign-in state and the client secret are left
 * out. The credentials editor then only ever writes values, never reads them
 * (mann1x/cline#120).
 */

/** What a hidden value reads as in the webview. */
export const MCP_REDACTED_VALUE = "••••••••"

/**
 * A value that only names environment variables, with at most a scheme in
 * front: `${env:API_KEY}`, `Bearer ${env:API_KEY}`. It holds no secret, so
 * it is shown as written.
 */
export function isEnvironmentReference(value: string): boolean {
	return /^(?:[A-Za-z]+ )?\$\{env:[^}]+\}$/.test(value.trim())
}

export type McpCredentialKind = "headers" | "env"

/** Which credentials an entry carries: headers when it has a URL, else its environment. */
export function credentialKindOf(entry: Record<string, unknown>): McpCredentialKind {
	return typeof entry.url === "string" ? "headers" : "env"
}

function redactValues(values: unknown): Record<string, string> | undefined {
	if (!values || typeof values !== "object" || Array.isArray(values)) return undefined
	const out: Record<string, string> = {}
	for (const [name, value] of Object.entries(values as Record<string, unknown>)) {
		out[name] = typeof value === "string" && isEnvironmentReference(value) ? value : MCP_REDACTED_VALUE
	}
	return out
}

/** The entry as JSON with no secret in it, for the webview. Unparseable input gives `{}`. */
export function redactMcpServerConfig(config: string): string {
	let entry: Record<string, unknown>
	try {
		const parsed = JSON.parse(config)
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "{}"
		entry = parsed as Record<string, unknown>
	} catch {
		return "{}"
	}
	const { oauth: _state, oauthClient, headers, env, ...rest } = entry
	const out: Record<string, unknown> = { ...rest }
	const redactedHeaders = redactValues(headers)
	if (redactedHeaders) out.headers = redactedHeaders
	const redactedEnv = redactValues(env)
	if (redactedEnv) out.env = redactedEnv
	if (oauthClient && typeof oauthClient === "object") {
		const { clientSecret, ...client } = oauthClient as Record<string, unknown>
		out.oauthClient = clientSecret ? { ...client, clientSecret: MCP_REDACTED_VALUE } : client
	}
	return JSON.stringify(out)
}

/** The names of an entry's credentials, in order, and whether each one is shown as written. */
export function readCredentialNames(config: string): {
	kind: McpCredentialKind
	entries: Array<{ name: string; reference?: string }>
} {
	try {
		const entry = JSON.parse(config) as Record<string, unknown>
		const kind = credentialKindOf(entry)
		const values = (entry[kind] ?? {}) as Record<string, unknown>
		return {
			kind,
			entries: Object.entries(values).map(([name, value]) =>
				typeof value === "string" && isEnvironmentReference(value) ? { name, reference: value } : { name },
			),
		}
	} catch {
		return { kind: "env", entries: [] }
	}
}

/** A header name (an HTTP token) or an environment variable name, as each must be spelt. */
export function validCredentialName(kind: McpCredentialKind, name: string): boolean {
	return kind === "headers" ? /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) : /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
}

export interface McpCredentialChange {
	name: string
	/** The new value; absent removes the name. */
	value?: string
}

/**
 * The entry with the changes applied to its headers or environment. With
 * `clearAll` every one goes first. Throws on a name that cannot be one.
 */
export function applyCredentialChanges(
	entry: Record<string, unknown>,
	changes: readonly McpCredentialChange[],
	clearAll = false,
): Record<string, unknown> {
	const kind = credentialKindOf(entry)
	const current = entry[kind]
	const values: Record<string, string> =
		clearAll || !current || typeof current !== "object" ? {} : { ...(current as Record<string, string>) }
	for (const change of changes) {
		const name = change.name.trim()
		if (!validCredentialName(kind, name)) {
			throw new Error(
				kind === "headers"
					? `"${name}" cannot be a header name.`
					: `"${name}" cannot be an environment variable name: letters, digits and _, not starting with a digit.`,
			)
		}
		if (change.value === undefined) {
			delete values[name]
		} else {
			if (/[\r\n]/.test(change.value)) {
				throw new Error(`The value for "${name}" has a line break in it.`)
			}
			values[name] = change.value
		}
	}
	const { [kind]: _old, ...rest } = entry
	return Object.keys(values).length > 0 ? { ...rest, [kind]: values } : rest
}
