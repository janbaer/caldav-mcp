#!/usr/bin/env tsx
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { hrefFor } from "../src/tools/caldav-href.js";

const ABSOLUTE_URL = /^https?:\/\//u;
const RRULE_LINE = /^RRULE:(?<rule>.*)$/mu;
const RRULE_UNTIL = /(?:^|;)UNTIL=(?<until>[^;]*)/u;

interface ListedCalendar {
	displayName?: string;
	supportedComponents?: string[];
	url: string;
}

interface ToolResult {
	content?: Array<{ type: string; text: string }>;
	isError?: boolean;
}

function unwrapText(result: unknown): string {
	const r = result as ToolResult;
	const first = r.content?.[0];
	if (first?.type !== "text") {
		throw new Error(`Unexpected tool result shape: ${JSON.stringify(result)}`);
	}
	if (r.isError) {
		throw new Error(`Tool returned error: ${first.text}`);
	}
	return first.text;
}

function log(step: string, detail?: unknown) {
	const suffix =
		detail === undefined
			? ""
			: ` ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
	console.log(`▶ ${step}${suffix}`);
}

function requireEnv(name: string): string {
	const value = process.env[name];
	if (!value) {
		console.error(`Missing env var: ${name}`);
		process.exit(1);
	}
	return value;
}

function expectIcsProp(ics: string, name: string, expectedValue: string) {
	const actual = ics
		.match(new RegExp(`^${name}[;:](?<value>.*)$`, "mu"))
		?.groups?.value?.trim();
	if (actual !== expectedValue) {
		throw new Error(`${name} mismatch: ${actual} !== ${expectedValue}\n${ics}`);
	}
}

async function smokeWholeDayEvents(client: Client, calendarUrl: string) {
	// Whole-day dates are checked against the stored ICS: list_events does not
	// show VALUE=DATE or the RRULE, and both are where the off-by-ones hide.
	const auth = `Basic ${Buffer.from(
		`${requireEnv("CALDAV_USERNAME")}:${requireEnv("CALDAV_PASSWORD")}`
	).toString("base64")}`;
	async function fetchIcs(eventUid: string): Promise<string> {
		const url = new URL(
			hrefFor(calendarUrl, eventUid),
			requireEnv("CALDAV_BASE_URL")
		);
		const res = await fetch(url, { headers: { Authorization: auth } });
		if (!res.ok) {
			throw new Error(`GET ${url} failed: ${res.status}`);
		}
		return res.text();
	}

	const convertUid = unwrapText(
		await client.callTool({
			arguments: {
				calendarUrl,
				end: "2030-08-18T11:00:00Z",
				start: "2030-08-18T10:00:00Z",
				summary: "caldav-mcp smoke timed to whole-day",
			},
			name: "create_event",
		})
	);
	try {
		unwrapText(
			await client.callTool({
				arguments: { calendarUrl, uid: convertUid, wholeDay: true },
				name: "update_event",
			})
		);
		const ics = await fetchIcs(convertUid);
		expectIcsProp(ics, "DTSTART", "VALUE=DATE:20300818");
		expectIcsProp(ics, "DTEND", "VALUE=DATE:20300819");
		log("converted timed event to a one-day whole-day event");
	} finally {
		await client.callTool({
			arguments: { calendarUrl, uid: convertUid },
			name: "delete_event",
		});
	}

	// Whole-day round trip with a date written east of UTC (+09:00), then an
	// update that changes only the location. Regression test for whole-day
	// dates shifting a day earlier: on create, when the offset input was
	// converted by instant; on update, when the stored dates were carried over
	// as is. See src/tools/whole-day-date.ts.
	const offsetWholeDayDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
		.toISOString()
		.slice(0, 10);
	const offsetWholeDayIso = `${offsetWholeDayDate}T00:00:00+09:00`;
	const offsetWholeDayNextDate = new Date(`${offsetWholeDayDate}T00:00:00Z`);
	offsetWholeDayNextDate.setUTCDate(offsetWholeDayNextDate.getUTCDate() + 1);
	const offsetWholeDayDtstart = `VALUE=DATE:${offsetWholeDayDate.replaceAll("-", "")}`;
	const offsetWholeDayDtend = `VALUE=DATE:${offsetWholeDayNextDate
		.toISOString()
		.slice(0, 10)
		.replaceAll("-", "")}`;
	// A yearly rule ending four years on (a leap day stays valid), so the UNTIL
	// that create_event writes is checked too.
	const offsetWholeDayUntil = `${Number(offsetWholeDayDate.slice(0, 4)) + 4}${offsetWholeDayDate.slice(4)}`;
	async function listOffsetWholeDay(eventUid: string) {
		const windowStart = new Date(`${offsetWholeDayDate}T00:00:00Z`);
		windowStart.setUTCDate(windowStart.getUTCDate() - 1);
		const windowEnd = new Date(`${offsetWholeDayDate}T00:00:00Z`);
		windowEnd.setUTCDate(windowEnd.getUTCDate() + 2);
		const windowEvents = JSON.parse(
			unwrapText(
				await client.callTool({
					arguments: {
						calendarUrl,
						end: windowEnd.toISOString(),
						start: windowStart.toISOString(),
					},
					name: "list_events",
				})
			)
		) as Array<{ uid: string; start: string; location?: string }>;
		const event = windowEvents.find((e) => e.uid === eventUid);
		if (!event) {
			throw new Error(`Whole-day event ${eventUid} not found`);
		}
		return event;
	}
	function expectOffsetWholeDayDates(
		ics: string,
		stage: string,
		checkUntil: boolean
	) {
		try {
			expectIcsProp(ics, "DTSTART", offsetWholeDayDtstart);
			expectIcsProp(ics, "DTEND", offsetWholeDayDtend);
			if (!checkUntil) {
				return;
			}
			// ts-caldav writes a whole-day UNTIL in extended form (2030-10-26),
			// so compare the calendar day, not the spelling.
			const rrule = ics.match(RRULE_LINE)?.groups?.rule?.trim() ?? "";
			const until = rrule.match(RRULE_UNTIL)?.groups?.until ?? "";
			if (
				until.replaceAll("-", "") !== offsetWholeDayUntil.replaceAll("-", "")
			) {
				throw new Error(
					`RRULE UNTIL mismatch: ${until} !== ${offsetWholeDayUntil}\n${ics}`
				);
			}
		} catch (err) {
			throw new Error(
				`Whole-day dates moved ${stage} (input ${offsetWholeDayIso}): ${(err as Error).message}`,
				{ cause: err }
			);
		}
	}

	const offsetWholeDayUid = unwrapText(
		await client.callTool({
			arguments: {
				calendarUrl,
				end: offsetWholeDayIso,
				recurrenceRule: {
					freq: "YEARLY",
					until: `${offsetWholeDayUntil}T00:00:00+09:00`,
				},
				start: offsetWholeDayIso,
				summary: `caldav-mcp smoke whole-day ${offsetWholeDayDate}`,
				wholeDay: true,
			},
			name: "create_event",
		})
	);
	log("created whole-day event", {
		input: offsetWholeDayIso,
		uid: offsetWholeDayUid,
	});
	try {
		const offsetWholeDayListed = await listOffsetWholeDay(offsetWholeDayUid);
		const offsetWholeDayListedDate = offsetWholeDayListed.start;
		if (offsetWholeDayListedDate !== offsetWholeDayDate) {
			throw new Error(
				`Whole-day event date shifted on create: expected ${offsetWholeDayDate}, got ${offsetWholeDayListedDate} (input ${offsetWholeDayIso})`
			);
		}
		expectOffsetWholeDayDates(
			await fetchIcs(offsetWholeDayUid),
			"on create",
			true
		);
		log("verified whole-day event date", offsetWholeDayListedDate);

		const offsetWholeDayLocation = "caldav-mcp smoke location";
		unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl,
					location: offsetWholeDayLocation,
					uid: offsetWholeDayUid,
				},
				name: "update_event",
			})
		);
		const offsetWholeDayUpdated = await listOffsetWholeDay(offsetWholeDayUid);
		if (offsetWholeDayUpdated.location !== offsetWholeDayLocation) {
			throw new Error(
				`Location not updated: ${offsetWholeDayUpdated.location} !== ${offsetWholeDayLocation}`
			);
		}
		const offsetWholeDayUpdatedDate = offsetWholeDayUpdated.start;
		if (offsetWholeDayUpdatedDate !== offsetWholeDayDate) {
			throw new Error(
				`Whole-day event date shifted on a location-only update: expected ${offsetWholeDayDate}, got ${offsetWholeDayUpdatedDate}`
			);
		}
		expectOffsetWholeDayDates(
			await fetchIcs(offsetWholeDayUid),
			"on a location-only update",
			// Not UNTIL: ts-caldav 0.4.4 reads its own extended-form UNTIL
			// (2030-10-26) back wrong (ical.js parses it as 2029-10-31), so an
			// update that carries the rule over can't keep it, with or without
			// this conversion. That needs fixing in ts-caldav's writer.
			false
		);
		log("verified whole-day dates after a location-only update");
	} finally {
		await client.callTool({
			arguments: { calendarUrl, uid: offsetWholeDayUid },
			name: "delete_event",
		});
		log("deleted whole-day event");
	}
}

async function todoReminders(
	client: Client,
	calendarUrl: string,
	uid: string
): Promise<string[]> {
	const listed = JSON.parse(
		unwrapText(
			await client.callTool({
				arguments: { calendarUrl, status: "ALL" },
				name: "list_todos",
			})
		)
	) as { todos: Array<{ uid: string; reminders: string[] }> };
	const found = listed.todos.find((t) => t.uid === uid);
	if (!found) {
		throw new Error(`Todo ${uid} not found in list_todos`);
	}
	return found.reminders;
}

function assertReminders(actual: string[], expected: string[], when: string) {
	const times = (xs: string[]) => xs.map((x) => new Date(x).getTime());
	if (JSON.stringify(times(actual)) !== JSON.stringify(times(expected))) {
		throw new Error(
			`Todo reminders ${when}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`
		);
	}
}

async function smokeTodos(client: Client, calendars: ListedCalendar[]) {
	// VTODO round-trip: create → list → complete → update → delete on a
	// task-capable collection. Tasks often live in a separate VTODO calendar;
	// if the account has none, skip rather than fail (events already verified).
	const todoCalendar = calendars.find((c) =>
		c.supportedComponents?.includes("VTODO")
	);
	if (todoCalendar) {
		const todoCalendarUrl = todoCalendar.url;
		log("using todo calendar", todoCalendar.displayName ?? todoCalendarUrl);

		const todoSummary = `caldav-mcp smoke todo ${new Date().toISOString()}`;
		const reminderAt = new Date(
			Math.ceil(Date.now() / 60_000) * 60_000 + 23 * 60 * 60 * 1000
		).toISOString();
		const todoUid = unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl: todoCalendarUrl,
					due: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
					reminderAt,
					summary: todoSummary,
				},
				name: "create_todo",
			})
		);
		log("created todo", todoUid);

		const listedTodos = JSON.parse(
			unwrapText(
				await client.callTool({
					arguments: { calendarUrl: todoCalendarUrl, status: "ALL" },
					name: "list_todos",
				})
			)
		) as {
			todos: Array<{
				uid: string;
				summary: string;
				status: string;
				reminders: string[];
			}>;
		};
		const foundTodo = listedTodos.todos.find((t) => t.uid === todoUid);
		if (!foundTodo) {
			throw new Error(`Created todo ${todoUid} not found in list_todos`);
		}
		if (foundTodo.summary !== todoSummary) {
			throw new Error(
				`Todo summary mismatch: ${foundTodo.summary} !== ${todoSummary}`
			);
		}
		assertReminders(foundTodo.reminders, [reminderAt], "after create_todo");
		log("listed todo", { status: foundTodo.status, uid: foundTodo.uid });

		unwrapText(
			await client.callTool({
				arguments: { calendarUrl: todoCalendarUrl, uid: todoUid },
				name: "complete_todo",
			})
		);
		const completed = JSON.parse(
			unwrapText(
				await client.callTool({
					arguments: { calendarUrl: todoCalendarUrl, status: "COMPLETED" },
					name: "list_todos",
				})
			)
		) as { todos: Array<{ uid: string; status: string }> };
		if (
			!completed.todos.some(
				(t) => t.uid === todoUid && t.status === "COMPLETED"
			)
		) {
			throw new Error(`Todo ${todoUid} not COMPLETED after complete_todo`);
		}
		log("completed todo", todoUid);

		unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl: todoCalendarUrl,
					summary: `${todoSummary} (updated)`,
					uid: todoUid,
				},
				name: "update_todo",
			})
		);
		log("updated todo", todoUid);
		assertReminders(
			await todoReminders(client, todoCalendarUrl, todoUid),
			[reminderAt],
			"after an update_todo that leaves reminders alone"
		);

		const movedReminderAt = new Date(
			new Date(reminderAt).getTime() + 60 * 60 * 1000
		).toISOString();
		unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl: todoCalendarUrl,
					reminderAt: movedReminderAt,
					uid: todoUid,
				},
				name: "update_todo",
			})
		);
		assertReminders(
			await todoReminders(client, todoCalendarUrl, todoUid),
			[movedReminderAt],
			"after moving the reminder"
		);
		log("moved todo reminder", movedReminderAt);

		unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl: todoCalendarUrl,
					reminderAt: null,
					uid: todoUid,
				},
				name: "update_todo",
			})
		);
		assertReminders(
			await todoReminders(client, todoCalendarUrl, todoUid),
			[],
			"after clearing the reminder"
		);
		log("cleared todo reminder");

		unwrapText(
			await client.callTool({
				arguments: { calendarUrl: todoCalendarUrl, uid: todoUid },
				name: "delete_todo",
			})
		);
		const afterTodos = JSON.parse(
			unwrapText(
				await client.callTool({
					arguments: { calendarUrl: todoCalendarUrl, status: "ALL" },
					name: "list_todos",
				})
			)
		) as { todos: Array<{ uid: string }> };
		if (afterTodos.todos.some((t) => t.uid === todoUid)) {
			throw new Error(`Todo ${todoUid} still present after delete`);
		}
		log("verified todo deletion");
	} else {
		log("no VTODO-capable calendar found, skipping todo round-trip");
	}
}

// The server's startup line in --http mode (src/index.ts).
const LISTENING = /listening on (?<url>http:\/\/\S+\/mcp)/u;
const STARTUP_TIMEOUT_MS = 10_000;

function serverEnv(): Record<string, string> {
	return {
		CALDAV_BASE_URL: requireEnv("CALDAV_BASE_URL"),
		CALDAV_PASSWORD: requireEnv("CALDAV_PASSWORD"),
		CALDAV_USERNAME: requireEnv("CALDAV_USERNAME"),
		PATH: process.env.PATH ?? "",
		// Whole-day dates only shift east of UTC, so CI pins a zone here.
		...(process.env.TZ && { TZ: process.env.TZ }),
	};
}

async function connectStdio(client: Client): Promise<() => void> {
	await client.connect(
		new StdioClientTransport({
			args: ["dist/index.js"],
			command: "node",
			env: serverEnv(),
			stderr: "inherit",
		})
	);
	return () => undefined;
}

/**
 * Starts `dist/index.js --http` on an ephemeral port with a random token and
 * connects over Streamable HTTP. Returns a function that stops the server.
 */
async function connectHttp(client: Client): Promise<() => void> {
	const token = randomUUID();
	const child = spawn("node", ["dist/index.js", "--http"], {
		env: { ...serverEnv(), MCP_AUTH_TOKEN: token, MCP_PORT: "0" },
		stdio: ["ignore", "inherit", "pipe"],
	});
	const stop = () => {
		child.kill();
	};
	try {
		const url = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("HTTP server did not start within 10s")),
				STARTUP_TIMEOUT_MS
			);
			let stderr = "";
			child.stderr.on("data", (chunk: Buffer) => {
				process.stderr.write(chunk);
				stderr += chunk.toString();
				const found = stderr.match(LISTENING)?.groups?.url;
				if (found) {
					clearTimeout(timer);
					resolve(found);
				}
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`HTTP server exited with code ${code}`));
			});
		});
		await client.connect(
			new StreamableHTTPClientTransport(new URL(url), {
				requestInit: { headers: { Authorization: `Bearer ${token}` } },
			})
		);
		log("connected over HTTP", url);
	} catch (error) {
		stop();
		throw error;
	}
	return stop;
}

async function main() {
	const client = new Client({ name: "caldav-mcp-smoke", version: "0.0.0" });
	const stopServer =
		process.env.SMOKE_TRANSPORT === "http"
			? await connectHttp(client)
			: await connectStdio(client);
	try {
		await runSmoke(client);
	} finally {
		stopServer();
	}
}

async function runSmoke(client: Client) {
	log("connected to server");

	const { tools } = await client.listTools();
	const toolNames = tools.map((t) => t.name).sort();
	log("tools registered", toolNames);
	const expectedTools = [
		"create_event",
		"delete_event",
		"list_calendars",
		"list_events",
		"update_event",
		"create_todo",
		"list_todos",
		"update_todo",
		"complete_todo",
		"delete_todo",
	];
	for (const name of expectedTools) {
		if (!toolNames.includes(name)) {
			throw new Error(`Missing tool: ${name}`);
		}
	}

	const calendarsRaw = unwrapText(
		await client.callTool({ arguments: {}, name: "list_calendars" })
	);
	const calendars = JSON.parse(calendarsRaw) as ListedCalendar[];
	if (calendars.length === 0) {
		throw new Error("No calendars returned");
	}
	const calendarUrl = calendars[0].url;
	log("using calendar", calendars[0].displayName ?? calendarUrl);

	// Agents pass this URL back verbatim, so it must be absolute (#81). The
	// round-trips below therefore run on the absolute form. The origin may
	// differ from CALDAV_BASE_URL when the calendar home lives on another host.
	if (!ABSOLUTE_URL.test(calendarUrl)) {
		throw new Error(
			`list_calendars returned ${calendarUrl}, expected an absolute URL`
		);
	}
	const calendarPath = new URL(calendarUrl).pathname;

	const start = new Date(Date.now() + 60 * 60 * 1000);
	const end = new Date(start.getTime() + 30 * 60 * 1000);
	const summary = `caldav-mcp smoke ${start.toISOString()}`;

	const uid = unwrapText(
		await client.callTool({
			arguments: {
				calendarUrl,
				end: end.toISOString(),
				start: start.toISOString(),
				summary,
			},
			name: "create_event",
		})
	);
	log("created event", uid);

	const listed = JSON.parse(
		unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl,
					end: new Date(end.getTime() + 60_000).toISOString(),
					start: new Date(start.getTime() - 60_000).toISOString(),
				},
				name: "list_events",
			})
		)
	) as Array<{ uid: string; summary: string }>;
	const found = listed.find((e) => e.uid === uid);
	if (!found) {
		throw new Error(`Created event ${uid} not found in list_events`);
	}
	if (found.summary !== summary) {
		throw new Error(`Summary mismatch: ${found.summary} !== ${summary}`);
	}
	log("listed event", { summary: found.summary, uid: found.uid });

	const updatedSummary = `${summary} (updated)`;
	const updatedUid = unwrapText(
		await client.callTool({
			arguments: { calendarUrl, summary: updatedSummary, uid },
			name: "update_event",
		})
	);
	log("updated event", updatedUid);

	const deleted = unwrapText(
		await client.callTool({
			arguments: { calendarUrl, uid: updatedUid },
			name: "delete_event",
		})
	);
	log("deleted event", deleted);

	const after = JSON.parse(
		unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl,
					end: new Date(end.getTime() + 60_000).toISOString(),
					start: new Date(start.getTime() - 60_000).toISOString(),
				},
				name: "list_events",
			})
		)
	) as Array<{ uid: string }>;
	if (after.some((e) => e.uid === updatedUid)) {
		throw new Error(`Event ${updatedUid} still present after delete`);
	}
	log("verified deletion");

	// Callers holding a server-relative path from before #81 must keep working.
	// update_event goes through calendar-multiget, where the href form matters.
	// A path only addresses the calendar on CALDAV_BASE_URL's origin, so skip
	// this when the calendar lives on another host.
	if (
		new URL(calendarUrl).origin ===
		new URL(requireEnv("CALDAV_BASE_URL")).origin
	) {
		const relativeUid = unwrapText(
			await client.callTool({
				arguments: {
					calendarUrl: calendarPath,
					end: end.toISOString(),
					start: start.toISOString(),
					summary: `${summary} (relative path)`,
				},
				name: "create_event",
			})
		);
		try {
			unwrapText(
				await client.callTool({
					arguments: {
						calendarUrl: calendarPath,
						summary: `${summary} (relative path, updated)`,
						uid: relativeUid,
					},
					name: "update_event",
				})
			);
		} finally {
			unwrapText(
				await client.callTool({
					arguments: { calendarUrl: calendarPath, uid: relativeUid },
					name: "delete_event",
				})
			);
		}
		log("round-tripped event via server-relative path", calendarPath);
	} else {
		log("calendar is on another origin, skipping relative-path round-trip");
	}

	// End-to-end coverage for recurring events. Specific `until` → Date
	// conversion is asserted in create-event.test.ts / update-event.test.ts;
	// here we just verify the recurrence path round-trips through ts-caldav
	// against a real CalDAV server.
	const recurStart = new Date(Date.now() + 2 * 60 * 60 * 1000);
	const recurEnd = new Date(recurStart.getTime() + 30 * 60 * 1000);
	const recurUid = unwrapText(
		await client.callTool({
			arguments: {
				calendarUrl,
				end: recurEnd.toISOString(),
				recurrenceRule: {
					count: 3,
					freq: "DAILY",
				},
				start: recurStart.toISOString(),
				summary: `caldav-mcp smoke recur ${recurStart.toISOString()}`,
			},
			name: "create_event",
		})
	);
	log("created recurring event", recurUid);

	try {
		// A window after the first occurrence: a server that does not expand
		// returns the master, which list_events has to expand into the second
		// and third occurrence.
		const day = 24 * 60 * 60 * 1000;
		const occurrences = (
			JSON.parse(
				unwrapText(
					await client.callTool({
						arguments: {
							calendarUrl,
							end: new Date(recurStart.getTime() + 4 * day).toISOString(),
							start: new Date(recurEnd.getTime() + 60_000).toISOString(),
						},
						name: "list_events",
					})
				)
			) as Array<{ uid: string; start: string; recurring?: boolean }>
		).filter((e) => e.uid === recurUid);
		const starts = occurrences.map((e) => new Date(e.start).getTime());
		// iCalendar stores whole seconds.
		const first = Math.floor(recurStart.getTime() / 1000) * 1000;
		const expected = [1, 2].map((n) => first + n * day);
		if (
			JSON.stringify(starts) !== JSON.stringify(expected) ||
			!occurrences.every((e) => e.recurring === true)
		) {
			throw new Error(
				`Recurring event occurrences mismatch: ${JSON.stringify(occurrences)}`
			);
		}
		log("listed recurring event occurrences", occurrences.length);
	} finally {
		unwrapText(
			await client.callTool({
				arguments: { calendarUrl, uid: recurUid },
				name: "delete_event",
			})
		);
		log("deleted recurring event");
	}

	await smokeWholeDayEvents(client, calendarUrl);
	await smokeTodos(client, calendars);

	await client.close();
	console.log("\n✅ smoke test passed");
}

main().catch((err) => {
	console.error("\n❌ smoke test failed:", err);
	process.exit(1);
});
