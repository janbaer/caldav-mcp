#!/usr/bin/env tsx
// Agent eval for the event round trip: asks the agent to create a test event
// an hour from now, rename it, list it and delete it, then checks that it used
// create_event, update_event, list_events and delete_event, that its listing
// showed the new title, and that no event with the test title is left.
//
// SMOKE_SERVER picks the server to test (default `dist/index.js`), so the
// same eval runs against a build of `main`. Prints one `result:` line and
// deletes any event with the test title it finds afterwards, whatever the
// outcome.
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ask } from "./agent-eval.js";

const server = process.env.SMOKE_SERVER ?? "dist/index.js";
const expected = [
	"create_event",
	"update_event",
	"list_events",
	"delete_event",
];

function env(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`Missing env var: ${name}`);
	}
	return value;
}

function serverEnv(): Record<string, string> {
	return {
		CALDAV_BASE_URL: env("CALDAV_BASE_URL"),
		CALDAV_PASSWORD: env("CALDAV_PASSWORD"),
		CALDAV_USERNAME: env("CALDAV_USERNAME"),
		PATH: process.env.PATH ?? "",
		...(process.env.TZ && { TZ: process.env.TZ }),
	};
}

const mcpConfig = JSON.stringify({
	mcpServers: {
		caldav: {
			args: [server],
			command: "node",
			env: serverEnv(),
			type: "stdio",
		},
	},
});

function textOf(result: unknown): string {
	const { content } = result as { content?: Array<{ text?: string }> };
	return (content ?? []).map((c) => c.text ?? "").join("");
}

async function main() {
	const failures: string[] = [];
	const marker = `caldav-mcp smoke events ${randomUUID().slice(0, 8)}`;
	const renamed = `${marker} renamed`;

	const client = new Client({ name: "smoke-agent-events", version: "0" });
	await client.connect(
		new StdioClientTransport({
			args: [server],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	// Resolved from the server, so the check and cleanup also work against a
	// server whose tools have other names.
	const { tools } = await client.listTools();
	const toolNamed = (words: string) => {
		const name = tools.find(
			(t) => t.name.replace(/[-_]/gu, " ") === words
		)?.name;
		if (!name) {
			throw new Error(`no ${words} tool in ${tools.map((t) => t.name)}`);
		}
		return name;
	};

	let calls: string[] = [];
	try {
		const turn = ask(
			`Put a 30-minute test event called "${marker}" on the first calendar about an hour from now. Then rename it to "${renamed}", list that calendar's events to confirm the new title shows, and finally delete the event. If something fails partway, still delete it before you stop.`,
			randomUUID(),
			true,
			mcpConfig
		);
		calls = turn.calls.map((c) => c.name);
		if (turn.error) {
			failures.push(`agent error: ${turn.error}`);
		}
		const missing = expected.filter((name) => !calls.includes(name));
		if (missing.length > 0) {
			failures.push(`the agent did not call ${missing.join(", ")}`);
		}
		const listing = turn.calls.find(
			(c) => c.name === toolNamed("list events") && c.output?.includes(renamed)
		);
		if (!listing) {
			failures.push("the agent's listing did not show the new title");
		}
	} finally {
		const calendars = JSON.parse(
			textOf(
				await client.callTool({
					arguments: {},
					name: toolNamed("list calendars"),
				})
			)
		) as Array<{ url: string }>;
		const now = Date.now();
		const leftovers = await Promise.all(
			calendars.map(async ({ url }) => {
				const events = JSON.parse(
					textOf(
						await client.callTool({
							arguments: {
								calendarUrl: url,
								end: new Date(now + 6 * 3_600_000).toISOString(),
								start: new Date(now - 3_600_000).toISOString(),
							},
							name: toolNamed("list events"),
						})
					)
				) as Array<{ summary?: string; uid: string }>;
				return events
					.filter((e) => e.summary?.includes(marker))
					.map((e) => ({ summary: e.summary, uid: e.uid, url }));
			})
		);
		await Promise.all(
			leftovers.flat().map(({ summary, uid, url }) => {
				failures.push(`left behind: "${summary}" in ${url}`);
				return client.callTool({
					arguments: { calendarUrl: url, uid },
					name: toolNamed("delete event"),
				});
			})
		);
		await client.close();
	}

	for (const f of failures) {
		console.log(`✗ ${f}`);
	}
	console.log(
		`result: ${failures.length ? "fail" : "pass"} server=${server} calls=${JSON.stringify([calls.length])} tools=${JSON.stringify(calls)}`
	);
	process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
	console.log(`result: error ${String(error)}`);
	process.exitCode = 1;
});
