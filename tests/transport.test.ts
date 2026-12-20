import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resetZenTlsSession, zenTlsFetch } from "../transport.ts";

const CIPHER_COUNT = 17;

test("zenTlsFetch uses the impersonated-TLS session and returns a native Response", async () => {
	resetZenTlsSession();
	const createOptions: Record<string, unknown>[] = [];
	const fetches: { url: string; init: Record<string, unknown> }[] = [];
	const wreq = {
		createSession: async (options: Record<string, unknown>) => {
			createOptions.push(options);
			return {
				fetch: async (url: string, init: Record<string, unknown>) => {
					fetches.push({ url, init });
					return {
						status: 200,
						statusText: "OK",
						headers: { forEach: (cb: (value: string, key: string) => void) => cb("text/event-stream", "content-type") },
						body: "data: ok\n\n",
					};
				},
			};
		},
	};
	const controller = new AbortController();
	const res = await zenTlsFetch(
		"https://opencode.ai/inference/v1/chat/completions",
		{ method: "POST", headers: { "x-test": "1" }, body: "{}", signal: controller.signal },
		{ loadWreq: async () => wreq },
	);
	assert.equal(createOptions.length, 1);
	const emulation = createOptions[0]!.emulation as { tlsOptions: { cipherList: string } };
	assert.equal(emulation.tlsOptions.cipherList.split(":").length, CIPHER_COUNT);
	assert.ok(emulation.tlsOptions.cipherList.startsWith("TLS_AES_128_GCM_SHA256"), "cipher list order must stay verbatim");
	assert.equal(fetches.length, 1);
	assert.equal(fetches[0]!.url, "https://opencode.ai/inference/v1/chat/completions");
	assert.equal(fetches[0]!.init.method, "POST");
	assert.deepEqual(fetches[0]!.init.headers, { "x-test": "1" });
	assert.equal(fetches[0]!.init.body, "{}");
	assert.equal(fetches[0]!.init.signal, controller.signal);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("content-type"), "text/event-stream");
	assert.equal(await res.text(), "data: ok\n\n");
});

test("zenTlsFetch reuses one session across requests", async () => {
	resetZenTlsSession();
	let created = 0;
	let fetched = 0;
	const wreq = {
		createSession: async () => {
			created += 1;
			return {
				fetch: async () => {
					fetched += 1;
					return { status: 200, headers: { forEach: () => {} }, body: "ok" };
				},
			};
		},
	};
	const loadWreq = async () => wreq;
	await zenTlsFetch("https://opencode.ai/a", {}, { loadWreq });
	await zenTlsFetch("https://opencode.ai/b", {}, { loadWreq });
	assert.equal(created, 1);
	assert.equal(fetched, 2);
});

test("zenTlsFetch falls back to native fetch when wreq-js is unavailable", async () => {
	resetZenTlsSession();
	const calls: { input: unknown; init: RequestInit | undefined }[] = [];
	const nativeFetch = (async (input: unknown, init?: RequestInit) => {
		calls.push({ input, init });
		return new Response("native", { status: 200 });
	}) as unknown as typeof fetch;
	const res = await zenTlsFetch(
		"https://opencode.ai/a",
		{ method: "POST", body: "{}" },
		{ loadWreq: async () => Promise.reject(new Error("MODULE_NOT_FOUND")), nativeFetch },
	);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.input, "https://opencode.ai/a");
	assert.equal(calls[0]!.init?.method, "POST");
	assert.equal(await res.text(), "native");
});
