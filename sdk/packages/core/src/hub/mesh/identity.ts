/**
 * A hub's identity for other hubs: an ECDSA P-256 key, made once and kept
 * in `<data>/hub/mesh/`, and a self-signed certificate for it. The SHA-256
 * of the public key is the hub's id. Written without a library (Windows
 * hosts have no openssl): a small DER writer and `crypto.sign`.
 *
 * The certificate names the hub's own addresses (Bun 1.4 checks the address
 * dialled against it and ignores `servername`), so it is reissued with the
 * same key when they change; peers pin the key, not the certificate.
 */
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
	X509Certificate,
} from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";

/** The name every hub certificate carries, and peers ask for. */
export const HUB_TLS_NAME = "cerebriline-hub";

export interface HubIdentity {
	certPem: string;
	keyPem: string;
	/** SHA-256 of the public key (SPKI DER), hex: the hub's id. */
	fingerprint: string;
}

// --- DER ------------------------------------------------------------------

function length(n: number): Buffer {
	if (n < 0x80) return Buffer.from([n]);
	const bytes: number[] = [];
	for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
	const body = Buffer.concat(content);
	return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const seq = (...c: Buffer[]) => tlv(0x30, ...c);
const set = (...c: Buffer[]) => tlv(0x31, ...c);

function oid(dotted: string): Buffer {
	const parts = dotted.split(".").map(Number);
	const out = [40 * parts[0] + parts[1]];
	for (const part of parts.slice(2)) {
		const chunk = [part & 0x7f];
		for (let v = part >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
		out.push(...chunk);
	}
	return tlv(0x06, Buffer.from(out));
}

function integer(bytes: Buffer): Buffer {
	let body = bytes;
	while (body.length > 1 && body[0] === 0 && !(body[1] & 0x80))
		body = body.subarray(1);
	if (body[0] & 0x80) body = Buffer.concat([Buffer.from([0]), body]);
	return tlv(0x02, body);
}

function time(date: Date): Buffer {
	const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
	// UTCTime through 2049, GeneralizedTime after (RFC 5280 4.1.2.5).
	return date.getUTCFullYear() < 2050
		? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`))
		: tlv(0x18, Buffer.from(`${iso}Z`));
}

const ECDSA_SHA256 = "1.2.840.10045.4.3.2";

function name(cn: string): Buffer {
	return seq(set(seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(cn)))));
}

/**
 * Virtual interfaces no other hub dials: container bridges (Docker, libvirt)
 * and Windows' Hyper-V/WSL switches. Their addresses change with every
 * network made, and each change would reissue the certificate.
 */
export function isVirtualInterface(name: string): boolean {
	return (
		/^(docker|br-|veth|virbr|cni|flannel|cali|podman|lxc|lxd)/i.test(name) ||
		/^vEthernet \((WSL|Default Switch)/i.test(name)
	);
}

/** The names a hub's certificate carries: its own, the host's, loopback and every LAN IPv4 address. */
export function localHubNames(
	interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): { dns: string[]; ips: string[] } {
	const ips = new Set<string>(["127.0.0.1"]);
	for (const [name, entries] of Object.entries(interfaces)) {
		if (isVirtualInterface(name)) continue;
		for (const entry of entries ?? []) {
			if (entry.family === "IPv4" && !entry.internal) ips.add(entry.address);
		}
	}
	const host = hostname().trim();
	const dns = [HUB_TLS_NAME];
	if (host && /^[A-Za-z0-9.-]+$/.test(host)) dns.push(host.toLowerCase());
	return { dns, ips: [...ips] };
}

function ipBytes(ip: string): Buffer {
	return Buffer.from(ip.split(".").map(Number));
}

/** The DNS names and IP addresses a certificate names. */
export function certificateNames(certPem: string): {
	dns: string[];
	ips: string[];
} {
	const san = new X509Certificate(certPem).subjectAltName ?? "";
	const dns: string[] = [];
	const ips: string[] = [];
	for (const part of san.split(/,\s*/)) {
		if (part.startsWith("DNS:")) dns.push(part.slice(4).toLowerCase());
		else if (part.startsWith("IP Address:")) ips.push(part.slice(11));
	}
	return { dns, ips };
}

/** Whether a certificate names this host or address. */
export function certificateNamesHost(certPem: string, host: string): boolean {
	const names = certificateNames(certPem);
	return names.ips.includes(host) || names.dns.includes(host.toLowerCase());
}

/** SHA-256 of a public key's SPKI DER, hex. */
function keyId(publicKey: KeyObject): string {
	return createHash("sha256")
		.update(publicKey.export({ type: "spki", format: "der" }))
		.digest("hex");
}

/**
 * A certificate for a key (a new one unless given), naming `names`, valid
 * from yesterday for twenty years.
 */
export function createHubIdentity(
	now = new Date(),
	options: { keyPem?: string; names?: { dns: string[]; ips: string[] } } = {},
): HubIdentity {
	const { publicKey, privateKey } = options.keyPem
		? (() => {
				const privateKey = createPrivateKey(options.keyPem as string);
				return { privateKey, publicKey: createPublicKey(privateKey) };
			})()
		: generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const names = options.names ?? localHubNames();
	const serial = randomBytes(16);
	serial[0] &= 0x7f;
	const notBefore = new Date(now.getTime() - 24 * 3600_000);
	const notAfter = new Date(now.getTime());
	notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 20);
	const algorithm = seq(oid(ECDSA_SHA256));
	const extensions = tlv(
		0xa3,
		seq(
			// Basic constraints, critical, CA: the certificate is its own anchor.
			seq(
				oid("2.5.29.19"),
				tlv(0x01, Buffer.from([0xff])),
				tlv(0x04, seq(tlv(0x01, Buffer.from([0xff])))),
			),
			// Subject alternative name: the hub's names and addresses.
			seq(
				oid("2.5.29.17"),
				tlv(
					0x04,
					seq(
						...names.dns.map((n) => tlv(0x82, Buffer.from(n))),
						...names.ips.map((ip) => tlv(0x87, ipBytes(ip))),
					),
				),
			),
		),
	);
	const tbs = seq(
		tlv(0xa0, integer(Buffer.from([2]))),
		integer(serial),
		algorithm,
		name(HUB_TLS_NAME),
		seq(time(notBefore), time(notAfter)),
		name(HUB_TLS_NAME),
		publicKey.export({ type: "spki", format: "der" }),
		extensions,
	);
	const signature = sign("sha256", tbs, {
		key: privateKey,
		dsaEncoding: "der",
	});
	const der = seq(tbs, algorithm, tlv(0x03, Buffer.from([0]), signature));
	const body = der.toString("base64").replace(/.{64}/g, "$&\n").trimEnd();
	return {
		certPem: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`,
		keyPem:
			options.keyPem ??
			privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		fingerprint: keyId(publicKey),
	};
}

/** A hub's id from its certificate: SHA-256 of the public key, hex. */
export function certificateFingerprint(certPem: string): string {
	return keyId(new X509Certificate(certPem).publicKey);
}

/** The hub's identity in `dir`, made on first use. */
export function loadOrCreateHubIdentity(
	dir: string,
	names: { dns: string[]; ips: string[] } = localHubNames(),
): HubIdentity {
	const certPath = join(dir, "hub-cert.pem");
	const keyPath = join(dir, "hub-key.pem");
	if (existsSync(certPath) && existsSync(keyPath)) {
		const certPem = readFileSync(certPath, "utf8");
		const keyPem = readFileSync(keyPath, "utf8");
		const have = certificateNames(certPem);
		const same = (a: string[], b: string[]) =>
			a.length === b.length && a.every((v) => b.includes(v));
		if (same(names.ips, have.ips) && same(names.dns, have.dns)) {
			return { certPem, keyPem, fingerprint: certificateFingerprint(certPem) };
		}
		// Its addresses changed: same key, so peers still know this hub.
		const reissued = createHubIdentity(new Date(), { keyPem, names });
		writeFileSync(certPath, reissued.certPem);
		return reissued;
	}
	mkdirSync(dir, { recursive: true });
	const identity = createHubIdentity(new Date(), { names });
	writeFileSync(keyPath, identity.keyPem, { mode: 0o600 });
	try {
		chmodSync(keyPath, 0o600);
	} catch {
		// Windows: the profile folder's ACL is what guards it.
	}
	writeFileSync(certPath, identity.certPem);
	return identity;
}

/** The hub's identity in `dir` as it is on disk, without making or reissuing one (for processes beside the hub). */
export function readHubIdentity(dir: string): HubIdentity | undefined {
	const certPath = join(dir, "hub-cert.pem");
	const keyPath = join(dir, "hub-key.pem");
	if (!existsSync(certPath) || !existsSync(keyPath)) return undefined;
	try {
		const certPem = readFileSync(certPath, "utf8");
		return {
			certPem,
			keyPem: readFileSync(keyPath, "utf8"),
			fingerprint: certificateFingerprint(certPem),
		};
	} catch {
		return undefined;
	}
}
