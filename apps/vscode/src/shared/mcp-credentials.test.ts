// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${env:VAR} references are the subject of these tests, written as the settings file holds them
import { describe, expect, it } from "vitest"
import {
	applyCredentialChanges,
	isEnvironmentReference,
	MCP_REDACTED_VALUE,
	readCredentialNames,
	redactMcpServerConfig,
} from "./mcp-credentials"
import { convertMcpServersToProtoMcpServers } from "./proto-conversions/mcp/mcp-server-conversion"

const REMOTE = {
	type: "streamableHttp",
	url: "https://mcp.example/mcp",
	timeout: 90,
	headers: { Authorization: "Bearer sk-live-123", "X-Team": "${env:TEAM_ID}", "X-Key": "Token ${env:KEY}" },
	oauthClient: { clientId: "abc", clientSecret: "client-secret-xyz" },
	oauth: { tokens: { access_token: "at-secret", refresh_token: "rt-secret" }, redirectUrl: "http://127.0.0.1:1/cb" },
}
const LOCAL = { command: "npx", args: ["-y", "server"], env: { API_KEY: "k-123", HOME_DIR: "${env:HOME}" } }

describe("MCP server credentials", () => {
	it("leaves no secret in what the webview is shown, and keeps what it reads", () => {
		const shown = redactMcpServerConfig(JSON.stringify(REMOTE))
		for (const secret of ["sk-live-123", "client-secret-xyz", "at-secret", "rt-secret"]) {
			expect(shown).not.toContain(secret)
		}
		const parsed = JSON.parse(shown)
		expect(parsed).toMatchObject({ url: REMOTE.url, timeout: 90, type: "streamableHttp", oauthClient: { clientId: "abc" } })
		expect(parsed.headers).toEqual({
			Authorization: MCP_REDACTED_VALUE,
			"X-Team": "${env:TEAM_ID}",
			"X-Key": "Token ${env:KEY}",
		})
		expect(parsed.oauth).toBeUndefined()
		expect(parsed.oauthClient.clientSecret).toBe(MCP_REDACTED_VALUE)

		const local = JSON.parse(redactMcpServerConfig(JSON.stringify(LOCAL)))
		expect(local).toEqual({
			command: "npx",
			args: ["-y", "server"],
			env: { API_KEY: MCP_REDACTED_VALUE, HOME_DIR: "${env:HOME}" },
		})
		expect(redactMcpServerConfig("not json")).toBe("{}")
		expect(redactMcpServerConfig("[1]")).toBe("{}")
	})

	it("redacts on the way to the webview", () => {
		const [proto] = convertMcpServersToProtoMcpServers([{ name: "x", config: JSON.stringify(REMOTE), status: "connected" }])
		expect(proto.config).not.toContain("sk-live-123")
		expect(proto.config).not.toContain("at-secret")
	})

	it("shows an environment reference as written, and nothing else", () => {
		expect(isEnvironmentReference("${env:API_KEY}")).toBe(true)
		expect(isEnvironmentReference("Bearer ${env:API_KEY}")).toBe(true)
		expect(isEnvironmentReference("Bearer sk-1 ${env:X}")).toBe(false)
		expect(isEnvironmentReference("${env:A}${env:B}")).toBe(false)
		expect(isEnvironmentReference("sk-123")).toBe(false)
	})

	it("reads the names from what the webview is shown", () => {
		expect(readCredentialNames(redactMcpServerConfig(JSON.stringify(REMOTE)))).toEqual({
			kind: "headers",
			entries: [
				{ name: "Authorization" },
				{ name: "X-Team", reference: "${env:TEAM_ID}" },
				{ name: "X-Key", reference: "Token ${env:KEY}" },
			],
		})
		expect(readCredentialNames(JSON.stringify({ command: "node" }))).toEqual({ kind: "env", entries: [] })
	})

	it("sets, replaces, removes and clears, touching nothing else", () => {
		const next = applyCredentialChanges(REMOTE, [
			{ name: "Authorization", value: "Bearer sk-new" },
			{ name: "X-Team" },
			{ name: "X-Extra", value: "1" },
		])
		expect(next.headers).toEqual({ Authorization: "Bearer sk-new", "X-Key": "Token ${env:KEY}", "X-Extra": "1" })
		expect(next.oauth).toEqual(REMOTE.oauth)
		expect(next.url).toBe(REMOTE.url)

		const cleared = applyCredentialChanges(REMOTE, [], true)
		expect(Object.hasOwn(cleared, "headers")).toBe(false)
		expect(applyCredentialChanges(REMOTE, [{ name: "NEW", value: "v" }], true).headers).toEqual({ NEW: "v" })

		const local = applyCredentialChanges(LOCAL, [{ name: "API_KEY", value: "k-new" }])
		expect(local.env).toEqual({ API_KEY: "k-new", HOME_DIR: "${env:HOME}" })
		expect(local.headers).toBeUndefined()
		expect(applyCredentialChanges({ command: "x" }, [{ name: "A", value: "1" }]).env).toEqual({ A: "1" })
	})

	it("refuses a name that cannot be one, and a value that would split a header", () => {
		expect(() => applyCredentialChanges(REMOTE, [{ name: "Bad Header", value: "1" }])).toThrow(/cannot be a header name/)
		expect(() => applyCredentialChanges(LOCAL, [{ name: "1KEY", value: "1" }])).toThrow(/environment variable name/)
		expect(() => applyCredentialChanges(REMOTE, [{ name: "X", value: "a\r\nInjected: 1" }])).toThrow(/line break/)
	})
})
