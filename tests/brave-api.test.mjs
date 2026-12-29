import { test } from "node:test";
import assert from "node:assert/strict";

import {
	engineStatusNotes,
	parseBraveApiResults,
	searchWeb,
	sessionEngineHealth,
} from "../src/search.ts";
import { isolateApiClient } from "./helpers.mjs";

// With a key the Brave lane uses the Search API; without one it still reads the
// public results page. A failing API call must stay visible and must not fall
// back to the page.

isolateApiClient({
	name: "brave",
	envKey: "BRAVE_API_KEY",
	resetRateLimit: () => sessionEngineHealth.clear(),
});

/** Run one search; every engine but Brave answers with an empty page. */
async function searchWithBrave(query, { status = 200, text = "" } = {}) {
	const calls = [];
	const result = await searchWeb(query, undefined, {
		engineDeadlineMs: 2000,
		fetchFn: async (url, options) => {
			calls.push({ url: new URL(url), headers: options.headers });
			const brave = url.includes("brave.com");
			return {
				text: brave ? text : "",
				url,
				status: brave ? status : 200,
				headers: { get: () => null },
				downloadedBytes: 0,
				contentLength: null,
				elapsedMs: 0,
			};
		},
	});
	const braveCalls = calls.filter((c) => c.url.hostname.endsWith("brave.com"));
	return { result, calls, braveCalls };
}

const API_BODY = JSON.stringify({
	web: {
		results: [
			{
				title: "Tom &amp; Jerry&#x27;s",
				url: "https://www.example.com/a",
				description: "Use Array&lt;T&gt; here",
			},
		],
	},
});

test("with a key, Brave is queried through the API and its results are merged", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { result, braveCalls } = await searchWithBrave("brave api & key", {
		text: API_BODY,
	});
	assert.equal(braveCalls.length, 1);
	const [{ url, headers }] = braveCalls;
	assert.equal(url.origin + url.pathname, "https://api.search.brave.com/res/v1/web/search");
	assert.equal(url.searchParams.get("q"), "brave api & key");
	assert.equal(url.searchParams.get("count"), "20");
	assert.equal(headers["X-Subscription-Token"], "brave-key-value-1");
	assert.equal(headers.Accept, "application/json");
	assert.equal(result.braveCount, 1);
	assert.equal(result.engineStatus.brave.status, "ok");
	assert.equal(result.results[0].title, "Tom & Jerry's");
	assert.equal(result.results[0].snippet, "Use Array<T> here");
});

test("the Brave key is sent to Brave only", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { calls } = await searchWithBrave("brave key isolation", { text: API_BODY });
	assert.equal(calls.length, 4);
	for (const { url, headers } of calls) {
		if (url.hostname === "api.search.brave.com") continue;
		assert.ok(!JSON.stringify(headers).includes("brave-key-value-1"), url.hostname);
		assert.equal(headers.Accept, "text/html");
	}
});

test("without a key, Brave still reads the public results page", async () => {
	const { result, braveCalls } = await searchWithBrave("brave keyless", {
		text: '<div data-type="web"><a href="https://nodejs.org"><div class="search-snippet-title">Node.js</div></a></div>',
	});
	assert.equal(braveCalls.length, 1);
	assert.equal(braveCalls[0].url.hostname, "search.brave.com");
	assert.equal(braveCalls[0].headers["X-Subscription-Token"], undefined);
	assert.equal(result.braveCount, 1);
});

test("a rejected key shows as an HTTP error, with no scrape behind it", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { result, braveCalls } = await searchWithBrave("brave bad key", {
		status: 422,
		text: '{"error":{"code":"SUBSCRIPTION_TOKEN_INVALID"}}',
	});
	assert.equal(braveCalls.length, 1);
	assert.equal(result.engineStatus.brave.status, "http_422");
	assert.ok(engineStatusNotes(result.engineStatus).includes("_(Brave: HTTP 422)_"));
});

test("used-up credit shows as quota, with no scrape behind it", async () => {
	process.env.BRAVE_API_KEY = "brave-key-value-1";
	const { result, braveCalls } = await searchWithBrave("brave no credit", {
		status: 402,
		text: '{"error":{"code":"CREDIT_EXHAUSTED"}}',
	});
	assert.equal(braveCalls.length, 1);
	assert.equal(result.engineStatus.brave.status, "quota");
});

test("parseBraveApiResults skips malformed entries and survives odd bodies", () => {
	const good = { title: "Good", url: "https://good.example/", description: 5 };
	const results = [
		null,
		"text",
		{},
		{ title: "no url" },
		{ title: "numeric url", url: 42 },
		{ title: 123, url: "https://a.example/" },
		good,
	];
	const parsed = parseBraveApiResults(JSON.stringify({ web: { results } }));
	assert.deepEqual(parsed, [
		{ title: "Good", url: good.url, snippet: "", domain: "good.example" },
	]);
	for (const body of ["", "<html>", "null", "{}", '{"web":{}}']) {
		assert.deepEqual(parseBraveApiResults(body), [], body);
	}
});
