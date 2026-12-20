import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
	fetchWithZenOverloadRetry,
	isZenOverloadResponse,
	shouldForgetZenSession,
	zenOverloadBackoffMs,
	ZEN_OVERLOAD_ATTEMPTS,
	ZEN_OVERLOAD_BASE_MS,
	ZEN_OVERLOAD_MAX_MS,
} from "../shared.ts";

test("shouldForgetZenSession: 403 gate and non-overload quota/429 errors", () => {
	assert.strictEqual(shouldForgetZenSession(undefined), false);
	assert.strictEqual(shouldForgetZenSession(""), false);
	assert.strictEqual(shouldForgetZenSession("   "), false);
	assert.strictEqual(
		shouldForgetZenSession("403 FreeTierError: OpenCode's free tier can only be used from within OpenCode"),
		true,
	);
	assert.strictEqual(shouldForgetZenSession("FreeTierError"), true);
	assert.strictEqual(shouldForgetZenSession("free tier can only be used"), true);
	assert.strictEqual(
		shouldForgetZenSession('429: {"type":"error","error":{"type":"FreeUsageLimitError"}}'),
		true,
	);
	assert.strictEqual(shouldForgetZenSession("usage limit reached"), true);
	assert.strictEqual(shouldForgetZenSession("insufficient quota"), true);
	assert.strictEqual(shouldForgetZenSession("HTTP 429"), true);
	assert.strictEqual(
		shouldForgetZenSession("429: The inference service is overloaded. Please try again later."),
		false,
	);
	assert.strictEqual(shouldForgetZenSession("ModelDeprecated: model removed"), false);
	assert.strictEqual(shouldForgetZenSession("has been deprecated"), false);
	assert.strictEqual(shouldForgetZenSession("500 internal error"), false);
});

test("isZenOverloadResponse: only 429 with overloaded body text", () => {
	assert.strictEqual(isZenOverloadResponse(429, '{"error":"The inference service is overloaded."}'), true);
	assert.strictEqual(isZenOverloadResponse(429, "OVERLOADED"), true);
	assert.strictEqual(isZenOverloadResponse(429, '{"type":"FreeUsageLimitError"}'), false);
	assert.strictEqual(isZenOverloadResponse(500, "overloaded"), false);
	assert.strictEqual(isZenOverloadResponse(403, "overloaded"), false);
});

test("zenOverloadBackoffMs: linear backoff clamped at max", () => {
	assert.strictEqual(ZEN_OVERLOAD_ATTEMPTS, 8);
	assert.strictEqual(ZEN_OVERLOAD_BASE_MS, 800);
	assert.strictEqual(ZEN_OVERLOAD_MAX_MS, 4000);
	assert.strictEqual(zenOverloadBackoffMs(1), 800);
	assert.strictEqual(zenOverloadBackoffMs(2), 1600);
	assert.strictEqual(zenOverloadBackoffMs(3), 2400);
	assert.strictEqual(zenOverloadBackoffMs(4), 3200);
	assert.strictEqual(zenOverloadBackoffMs(5), 4000);
	assert.strictEqual(zenOverloadBackoffMs(8), 4000);
});

const OVERLOAD = JSON.stringify({
	error: { type: "server_error", message: "The inference service is overloaded. Please try again later." },
});
const QUOTA = JSON.stringify({
	error: { type: "FreeUsageLimitError", message: "Free usage limit reached. Please try again later." },
});

function upstream(status: number, body: string): Response {
	return new Response(body, { status, headers: { "content-type": "application/json" } });
}

const noSleep = async () => {};

async function runRetry(
	responses: [number, string][],
	options: { signal?: AbortSignal; sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void> } = {},
) {
	let calls = 0;
	const fakeFetch = (async () => {
		const [status, body] = responses[Math.min(calls, responses.length - 1)]!;
		calls += 1;
		return upstream(status, body);
	}) as unknown as typeof fetch;
	const result = await fetchWithZenOverloadRetry(fakeFetch, "https://example.test/v1", {}, {
		signal: options.signal,
		sleep: options.sleep ?? noSleep,
		random: () => 0,
	});
	return { result, calls };
}

test("fetchWithZenOverloadRetry: retries an overloaded 429 and returns the recovered stream", async () => {
	const { result, calls } = await runRetry([[429, OVERLOAD], [200, "ok"]]);
	assert.strictEqual(calls, 2);
	assert.strictEqual(result.status, 200);
	assert.strictEqual(await result.text(), "ok");
});

test("fetchWithZenOverloadRetry: stops after eight attempts and leaves the last body readable", async () => {
	const { result, calls } = await runRetry([[429, OVERLOAD]]);
	assert.strictEqual(calls, 8);
	assert.strictEqual(result.status, 429);
	assert.strictEqual(await result.text(), OVERLOAD);
});

test("fetchWithZenOverloadRetry: does not retry a quota 429 or other failures", async () => {
	const quota = await runRetry([[429, QUOTA]]);
	assert.strictEqual(quota.calls, 1);
	assert.strictEqual(quota.result.status, 429);
	assert.strictEqual(await quota.result.text(), QUOTA);

	const server = await runRetry([[500, "boom"]]);
	assert.strictEqual(server.calls, 1);
	assert.strictEqual(server.result.status, 500);
});

test("fetchWithZenOverloadRetry: aborts during backoff instead of retrying", async () => {
	const controller = new AbortController();
	let calls = 0;
	const fakeFetch = (async () => {
		calls += 1;
		return upstream(429, OVERLOAD);
	}) as unknown as typeof fetch;
	await assert.rejects(
		() =>
			fetchWithZenOverloadRetry(fakeFetch, "https://example.test/v1", {}, {
				signal: controller.signal,
				sleep: async () => {
					controller.abort();
				},
				random: () => 0,
			}),
		(error: unknown) => (error as { name?: string }).name === "AbortError",
	);
	assert.strictEqual(calls, 1);
});
