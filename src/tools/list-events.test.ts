import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CalDAVClient } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { singleAccount } from "../accounts.js";
import { registerListEvents } from "./list-events.js";

type ToolHandler = (params: {
	calendarUrl: string;
	start: string;
	end: string;
}) => Promise<{ content: { type: string; text: string }[] }>;

describe("registerListEvents", () => {
	it("returns uid field for each event", async () => {
		// Create mock CalDAV client
		const mockClient = {
			getEvents: vi.fn().mockResolvedValue([
				{
					end: new Date("2025-10-13T11:00:00Z"),
					start: new Date("2025-10-13T10:00:00Z"),
					summary: "Test Event",
					uid: "event-123",
				},
				{
					end: new Date("2025-10-14T15:00:00Z"),
					start: new Date("2025-10-14T14:00:00Z"),
					summary: "Another Event",
					uid: "event-456",
				},
			]),
		};

		// Create mock MCP server with spied tool method
		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({
			name: "test-server",
			version: "0.1.0",
		});

		// Spy on the tool registration to capture the handler
		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "list_events") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		// Register the tool
		registerListEvents(singleAccount(mockClient as CalDAVClient), server);

		// Verify handler was captured
		expect(toolHandler).toBeDefined();

		// Call the tool handler
		const result = await toolHandler({
			calendarUrl: "/test/calendar/",
			end: "2025-10-31T23:59:59Z",
			start: "2025-10-01T00:00:00Z",
		});

		// Parse the response
		const events = JSON.parse(result.content[0].text);

		// Verify uid is included in each event
		expect(events).toHaveLength(2);
		expect(events[0]).toHaveProperty("uid", "event-123");
		expect(events[0]).toHaveProperty("summary", "Test Event");
		expect(events[1]).toHaveProperty("uid", "event-456");
		expect(events[1]).toHaveProperty("summary", "Another Event");
		expect(events[0]).not.toHaveProperty("recurring");
	});

	it("includes description and location when present, omits them when absent", async () => {
		const mockClient = {
			getEvents: vi.fn().mockResolvedValue([
				{
					description: "Meeting notes",
					end: new Date("2025-10-13T11:00:00Z"),
					location: "Conference Room A",
					start: new Date("2025-10-13T10:00:00Z"),
					summary: "Full Event",
					uid: "event-with-extras",
				},
				{
					end: new Date("2025-10-14T15:00:00Z"),
					start: new Date("2025-10-14T14:00:00Z"),
					summary: "Bare Event",
					uid: "event-bare",
				},
			]),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({ name: "test-server", version: "0.1.0" });
		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "list_events") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerListEvents(singleAccount(mockClient as CalDAVClient), server);
		expect(toolHandler).toBeDefined();

		const result = await toolHandler({
			calendarUrl: "/test/calendar/",
			end: "2025-10-31T23:59:59Z",
			start: "2025-10-01T00:00:00Z",
		});

		const events = JSON.parse(result.content[0].text);
		expect(events[0]).toHaveProperty("description", "Meeting notes");
		expect(events[0]).toHaveProperty("location", "Conference Room A");
		expect(events[1]).not.toHaveProperty("description");
		expect(events[1]).not.toHaveProperty("location");
	});

	it("includes events that started before the window but overlap it", async () => {
		const mockClient = {
			getEvents: vi.fn().mockResolvedValue([
				{
					end: new Date("2026-08-22T09:00:00Z"),
					start: new Date("2026-08-20T09:00:00Z"),
					summary: "Conference",
					uid: "spans-window",
				},
				{
					end: new Date("2026-08-21T00:30:00Z"),
					start: new Date("2026-08-20T23:30:00Z"),
					summary: "Late meeting",
					uid: "running-at-start",
				},
				{
					end: new Date("2026-08-21T13:00:00Z"),
					start: new Date("2026-08-21T12:00:00Z"),
					summary: "Lunch",
					uid: "inside-window",
				},
			]),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({ name: "test-server", version: "0.1.0" });
		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "list_events") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerListEvents(singleAccount(mockClient as CalDAVClient), server);
		expect(toolHandler).toBeDefined();

		const result = await toolHandler({
			calendarUrl: "/test/calendar/",
			end: "2026-08-22T00:00:00Z",
			start: "2026-08-21T00:00:00Z",
		});

		const events = JSON.parse(result.content[0].text);
		expect(events.map((e: { uid: string }) => e.uid)).toEqual([
			"spans-window",
			"running-at-start",
			"inside-window",
		]);
		expect(events[0]).toHaveProperty("start", "2026-08-20T09:00:00.000Z");
		expect(events[0]).toHaveProperty("end", "2026-08-22T09:00:00.000Z");
	});

	it("reports a whole-day event as plain dates and leaves timed events alone", async () => {
		const mockClient = {
			getEvents: vi.fn().mockResolvedValue([
				{
					end: new Date(2026, 7, 30),
					start: new Date(2026, 7, 25),
					summary: "Trip",
					uid: "whole-day",
					wholeDay: true,
				},
				{
					end: new Date("2026-08-25T11:00:00Z"),
					start: new Date("2026-08-25T10:00:00Z"),
					summary: "Lunch",
					uid: "timed",
				},
			]),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({ name: "test-server", version: "0.1.0" });
		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "list_events") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerListEvents(singleAccount(mockClient as CalDAVClient), server);
		expect(toolHandler).toBeDefined();

		const result = await toolHandler({
			calendarUrl: "/test/calendar/",
			end: "2026-09-01T00:00:00Z",
			start: "2026-08-01T00:00:00Z",
		});

		const [tripEvent, lunch] = JSON.parse(result.content[0].text);
		expect(tripEvent).toMatchObject({
			end: "2026-08-29",
			start: "2026-08-25",
			wholeDay: true,
		});
		expect(lunch).toMatchObject({
			end: "2026-08-25T11:00:00.000Z",
			start: "2026-08-25T10:00:00.000Z",
		});
		expect(lunch).not.toHaveProperty("wholeDay");
	});

	it("returns organizer and attendees without mailto:", async () => {
		const mockClient = {
			getEvents: vi.fn().mockResolvedValue([
				{
					customFields: {
						attendee: ["mailto:a@example.com", "mailto:b@example.com"],
						organizer: "mailto:o@example.com",
					},
					end: new Date("2025-10-13T11:00:00Z"),
					start: new Date("2025-10-13T10:00:00Z"),
					summary: "Meeting",
					uid: "event-scheduled",
				},
				{
					end: new Date("2025-10-14T15:00:00Z"),
					start: new Date("2025-10-14T14:00:00Z"),
					summary: "Solo",
					uid: "event-solo",
				},
			]),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({ name: "test-server", version: "0.1.0" });
		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "list_events") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerListEvents(
			singleAccount(mockClient as unknown as CalDAVClient),
			server
		);
		if (!toolHandler) {
			throw new Error("handler not registered");
		}

		const result = await (toolHandler as ToolHandler)({
			calendarUrl: "/test/calendar/",
			end: "2025-10-31T23:59:59Z",
			start: "2025-10-01T00:00:00Z",
		});

		const events = JSON.parse(result.content[0].text);
		expect(events[0]).toHaveProperty("organizer", "o@example.com");
		expect(events[0]).toHaveProperty("attendees", [
			"a@example.com",
			"b@example.com",
		]);
		expect(events[1]).not.toHaveProperty("organizer");
		expect(events[1]).not.toHaveProperty("attendees");
	});

	it("includes alarms and the free/busy status when the event has them", async () => {
		const mockClient = {
			getEvents: vi.fn().mockResolvedValue([
				{
					alarms: [
						{ action: "DISPLAY", description: "Lunch", trigger: "-PT30M" },
						{ action: "EMAIL", trigger: "-P1D" },
					],
					customFields: { transp: "TRANSPARENT" },
					end: new Date("2026-08-25T11:00:00Z"),
					start: new Date("2026-08-25T10:00:00Z"),
					summary: "Lunch",
					uid: "with-extras",
				},
				{
					end: new Date("2026-08-25T13:00:00Z"),
					start: new Date("2026-08-25T12:00:00Z"),
					summary: "Plain",
					uid: "plain",
				},
			]),
		};

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({ name: "test-server", version: "0.1.0" });
		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "list_events") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;

		registerListEvents(singleAccount(mockClient as CalDAVClient), server);
		expect(toolHandler).toBeDefined();

		const result = await toolHandler({
			calendarUrl: "/test/calendar/",
			end: "2026-08-26T00:00:00Z",
			start: "2026-08-25T00:00:00Z",
		});

		const [extras, plain] = JSON.parse(result.content[0].text);
		expect(extras.alarms).toEqual([
			{ action: "DISPLAY", trigger: "-PT30M" },
			{ action: "EMAIL", trigger: "-P1D" },
		]);
		expect(extras.transparent).toBe(true);
		expect(plain).not.toHaveProperty("alarms");
		expect(plain).not.toHaveProperty("transparent");
	});
});

// Runs ts-caldav's own reader, with only the HTTP call stubbed, so the
// series arrives the way a server that does not expand sends it.
describe("registerListEvents with a recurring series", () => {
	const weeklyAllDay = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example Corp//Calendar//EN",
		"BEGIN:VEVENT",
		"UID:series-1",
		"DTSTAMP:20260101T000000Z",
		"DTSTART;VALUE=DATE:20240105",
		"DTEND;VALUE=DATE:20240106",
		"RRULE:FREQ=WEEKLY",
		"SUMMARY:Cleaning day",
		"END:VEVENT",
		"END:VCALENDAR",
	].join("\r\n");

	async function listWeek(start: string, end: string) {
		const client = new CalDAVClient({
			auth: { password: "secret", type: "basic", username: "user" },
			baseUrl: "https://caldav.example.com",
		});
		const report = vi
			.spyOn(client, "report")
			.mockResolvedValue(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	<d:response>
		<d:href>/f/test-calendar/series-1.ics</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"abc123"</d:getetag>
				<cal:calendar-data>${weeklyAllDay}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>
</d:multistatus>`);

		let toolHandler: ToolHandler | null = null;
		const server = new McpServer({ name: "test-server", version: "0.1.0" });
		const originalRegisterTool = server.registerTool.bind(server);
		server.registerTool = vi.fn(
			(name: string, config: unknown, handler: ToolHandler) => {
				if (name === "list_events") {
					toolHandler = handler;
				}
				return originalRegisterTool(name, config, handler);
			}
		) as typeof server.registerTool;
		registerListEvents(singleAccount(client), server);
		if (!toolHandler) {
			throw new Error("handler not registered");
		}
		const result = await (toolHandler as ToolHandler)({
			calendarUrl: "/f/test-calendar/",
			end,
			start,
		});
		return { events: JSON.parse(result.content[0].text), report };
	}

	it("lists each occurrence in the window instead of the first one", async () => {
		const { events } = await listWeek(
			"2026-08-01T00:00:00+02:00",
			"2026-08-15T00:00:00+02:00"
		);
		expect(events).toEqual([
			{
				end: "2026-08-07",
				recurring: true,
				start: "2026-08-07",
				summary: "Cleaning day",
				uid: "series-1",
				wholeDay: true,
			},
			{
				end: "2026-08-14",
				recurring: true,
				start: "2026-08-14",
				summary: "Cleaning day",
				uid: "series-1",
				wholeDay: true,
			},
		]);
	});

	it("does not ask the server to expand recurring events", async () => {
		const { report } = await listWeek(
			"2026-08-01T00:00:00+02:00",
			"2026-08-15T00:00:00+02:00"
		);
		expect(report.mock.calls[0]?.[1]).not.toContain("expand");
	});
});
