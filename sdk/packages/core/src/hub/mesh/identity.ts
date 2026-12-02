/**
 * A hub's identity for other hubs: a self-signed ECDSA P-256 certificate,
 * made once and kept with its key in `<data>/hub/mesh/`. Its SHA-256
 * fingerprint is the hub's id. Written without a library (Windows hosts
 * have no openssl): a small DER writer and `crypto.sign`.
 *
 * Peers pin the certificate itself (`tls: { ca, servername: HUB_TLS_NAME }`),
 * so the name in it is fixed and the address a peer dials may change.
 */
import {
	createHash,
	generateKeyPairSync,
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
import { join } from "node:path";

/** The name every hub certificate carries, and peers ask for. */
export const HUB_TLS_NAME = "cerebriline-hub";

export interface HubIdentity {
	certPem: string;
	keyPem: string;
	/** SHA-256 of the certificate's DER, hex: the hub's id. */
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

/** A new certificate and key, valid from yesterday for twenty years. */
export function createHubIdentity(now = new Date()): HubIdentity {
	const { publicKey, privateKey } = generateKeyPairSync("ec", {
		namedCurve: "prime256v1",
	});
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
			// Subject alternative name: DNS HUB_TLS_NAME.
			seq(
				oid("2.5.29.17"),
				tlv(0x04, seq(tlv(0x82, Buffer.from(HUB_TLS_NAME)))),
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
		keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		fingerprint: createHash("sha256").update(der).digest("hex"),
	};
}

/** SHA-256 of a PEM certificate's DER, hex. */
export function certificateFingerprint(certPem: string): string {
	return createHash("sha256")
		.update(new X509Certificate(certPem).raw)
		.digest("hex");
}

/** The hub's identity in `dir`, made on first use. */
export function loadOrCreateHubIdentity(dir: string): HubIdentity {
	const certPath = join(dir, "hub-cert.pem");
	const keyPath = join(dir, "hub-key.pem");
	if (existsSync(certPath) && existsSync(keyPath)) {
		const certPem = readFileSync(certPath, "utf8");
		return {
			certPem,
			keyPem: readFileSync(keyPath, "utf8"),
			fingerprint: certificateFingerprint(certPem),
		};
	}
	mkdirSync(dir, { recursive: true });
	const identity = createHubIdentity();
	writeFileSync(keyPath, identity.keyPem, { mode: 0o600 });
	try {
		chmodSync(keyPath, 0o600);
	} catch {
		// Windows: the profile folder's ACL is what guards it.
	}
	writeFileSync(certPath, identity.certPem);
	return identity;
}
