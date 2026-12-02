import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { readScheduling } from "./calendar-address.js";
import { readTransparent } from "./event-extras.js";
import { expandEvents } from "./recurrence.js";
import { wholeDaySpan } from "./whole-day-date.js";

interface ListEventsInput {
	calendarUrl: string;
	end: string;
	start: string;
}

export const listEventsDefinition = {
	description:
		"List all events between start and end date in the calendar specified by its URL. A whole-day event has `wholeDay: true` and plain calendar dates (`YYYY-MM-DD`) as `start` and `end`; `end` is the last day the event covers (inclusive, not the exclusive iCalendar DTEND). These dates can be passed to create_event and update_event as they are, together with `wholeDay: true`. Every other event has ISO 8601 instants. A recurring series is listed once per occurrence in the timeframe, each with `recurring: true`, its own `start` and `end`, and the series' `uid`. update_event and delete_event act on that `uid`, so they change or remove the whole series, not one occurrence, and an occurrence's dates passed to update_event become the start of the whole series.",
	inputSchema: {
		calendarUrl: z.string(),
		end: z
			.string()
			.refine((val) => !Number.isNaN(Date.parse(val)), {
				message: "Invalid date string",
			})
			.describe("End date (ISO 8601)"),
		start: z
			.string()
			.refine((val) => !Number.isNaN(Date.parse(val)), {
				message: "Invalid date string",
			})
			.describe("Start date (ISO 8601)"),
	},
	name: "list_events",
	returns:
		"A list of events that fall within the given timeframe, each containing `uid`, `summary`, `start`, `end`, and optionally `description`, `location`, `organizer` (email), `attendees` (emails), `alarms` (each with `action` and `trigger`, e.g. `-PT30M`) and `transparent` (true when the event is marked free). A whole-day event also carries `wholeDay: true`, and its `start` and `end` are plain calendar dates (`YYYY-MM-DD`) with `end` being the last day covered. An occurrence of a recurring series carries `recurring: true`, so several entries can share a `uid`; entries are sorted by `start`.",
} as const;

export function registerListEvents(accounts: Accounts, server: McpServer) {
	server.registerTool(
		listEventsDefinition.name,
		{
			description: listEventsDefinition.description,
			inputSchema: listEventsDefinition.inputSchema,
		},
		async (args: ListEventsInput) => {
			const { start, end } = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);
			const windowStart = new Date(start);
			const windowEnd = new Date(end);
			const allEvents = await client.getEvents(calendarUrl, {
				end: windowEnd,
				start: windowStart,
			});
			const occurrences = expandEvents(allEvents, windowStart, windowEnd);
			const data = occurrences.map(({ event: e, ...occurrence }) => {
				const { organizer, attendees } = readScheduling(e.customFields);
				const transparent = readTransparent(e.customFields);
				return {
					...(e.wholeDay === true
						? { ...wholeDaySpan(occurrence), wholeDay: true }
						: { end: occurrence.end, start: occurrence.start }),
					summary: e.summary,
					uid: e.uid,
					...(e.description && { description: e.description }),
					...(e.location && { location: e.location }),
					...(organizer && { organizer }),
					...(attendees.length > 0 && { attendees }),
					...(e.alarms?.length && {
						alarms: e.alarms.map(({ action, trigger }) => ({
							action,
							trigger,
						})),
					}),
					...(transparent !== undefined && { transparent }),
					...(occurrence.recurring && { recurring: true }),
				};
			});
			return {
				content: [{ text: JSON.stringify(data), type: "text" }],
			};
		}
	);
}
