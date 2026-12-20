// TLS-impersonating transport for opencode.ai's free tier.
//
// Verified live 2026-12-20: the same shaped request (same headers, same
// timestamped session id) answers 429 FreeUsageLimitError over Node's native
// fetch and 200 over the cipher list below. wreq-js is an optional dependency;
// when it is absent or fails to initialize, requests fall back to native fetch.
const OPENCODE_CIPHER_LIST = [
	"TLS_AES_128_GCM_SHA256",
	"TLS_AES_256_GCM_SHA384",
	"TLS_CHACHA20_POLY1305_SHA256",
	"ECDHE-ECDSA-AES128-GCM-SHA256",
	"ECDHE-RSA-AES128-GCM-SHA256",
	"ECDHE-ECDSA-AES256-GCM-SHA384",
	"ECDHE-RSA-AES256-GCM-SHA384",
	"ECDHE-ECDSA-CHACHA20-POLY1305",
	"ECDHE-RSA-CHACHA20-POLY1305",
	"ECDHE-ECDSA-AES128-SHA",
	"ECDHE-RSA-AES128-SHA",
	"ECDHE-ECDSA-AES256-SHA",
	"ECDHE-RSA-AES256-SHA",
	"AES128-GCM-SHA256",
	"AES256-GCM-SHA384",
	"AES128-SHA",
	"AES256-SHA",
].join(":");

const DEFAULT_TIMEOUT_MS = 120_000;

/** Structural slice of wreq-js used here (kept local to avoid a hard types dep). */
interface WreqResponse {
	status: number;
	statusText?: string;
	headers?: { forEach?: (cb: (value: string, key: string) => void) => void };
	body?: unknown;
}
interface WreqSession {
	fetch(url: string, init: Record<string, unknown>): Promise<WreqResponse>;
	close?(): Promise<void>;
}
interface WreqModule {
	createSession?: (options: Record<string, unknown>) => Promise<WreqSession>;
}

let sessionPromise: Promise<WreqSession | null> | null = null;
const nativeFetchAtLoad = globalThis.fetch.bind(globalThis);

async function loadWreq(): Promise<WreqModule> {
	const specifier: string = "wreq-js";
	return (await import(specifier)) as WreqModule;
}

async function session(load: () => Promise<WreqModule>): Promise<WreqSession | null> {
	if (!sessionPromise) {
		sessionPromise = load()
			.then((wreq) => {
				if (typeof wreq.createSession !== "function") return null;
				return wreq.createSession({ emulation: { tlsOptions: { cipherList: OPENCODE_CIPHER_LIST } } });
			})
			.catch(() => {
				sessionPromise = null;
				return null;
			});
	}
	return sessionPromise;
}

/** Drop the cached session so the next call builds a fresh one. */
export function resetZenTlsSession(): void {
	const pending = sessionPromise;
	sessionPromise = null;
	void pending?.then((session) => session?.close?.()).catch(() => {});
}

export interface ZenTlsFetchOptions {
	/** Test seam: defaults to dynamically importing `wreq-js`. */
	loadWreq?: () => Promise<WreqModule>;
	/** Test seam: used when wreq-js is unavailable. */
	nativeFetch?: typeof fetch;
}

function plainHeaders(headers: RequestInit["headers"]): Record<string, string> {
	if (!headers) return {};
	if (typeof (headers as Headers).forEach === "function" && !Array.isArray(headers)) {
		return Object.fromEntries(new Headers(headers as Headers).entries());
	}
	if (Array.isArray(headers)) return Object.fromEntries(headers);
	return headers as Record<string, string>;
}

/**
 * Fetch a Zen endpoint through the impersonated-TLS session. Returns a native
 * Response so `.body` / `.text()` / `.json()` consumers keep working. Falls
 * back to `nativeFetch` when wreq-js is missing or fails to initialize.
 */
export async function zenTlsFetch(
	input: string | URL | Request,
	init: RequestInit = {},
	options: ZenTlsFetchOptions = {},
): Promise<Response> {
	const nativeFetch = options.nativeFetch ?? nativeFetchAtLoad;
	const load = options.loadWreq ?? loadWreq;
	const active = await session(load);
	if (!active) return nativeFetch(input, init);

	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const request = {
		method: init.method ?? "GET",
		headers: plainHeaders(init.headers),
		redirect: "follow",
		timeout: DEFAULT_TIMEOUT_MS,
		...(init.body !== undefined && typeof init.body === "string" ? { body: init.body } : {}),
		...(init.signal ? { signal: init.signal } : {}),
	};
	const res = await active.fetch(url, request);
	const headers: Record<string, string> = {};
	res.headers?.forEach?.((value, key) => {
		headers[key] = value;
	});
	return new Response((res.body ?? null) as ConstructorParameters<typeof Response>[0], {
		status: res.status,
		statusText: res.statusText ?? "",
		headers,
	});
}
