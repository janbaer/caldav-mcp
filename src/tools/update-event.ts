import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { hrefFor } from "./caldav-href.js";
import {
	assertOrganizerForAttendees,
	emailAddressOrEmptySchema,
	emailAddressSchema,
	readScheduling,
	toCalAddress,
} from "./calendar-address.js";
import {
	reminderBeforeSchema,
	transparentSchema,
	updatedAlarms,
	updatedCustomFields,
} from "./event-extras.js";
import type { RecurrenceRuleInput } from "./recurrence-rule.js";
import { recurrenceRuleSchema, toRecurrenceRule } from "./recurrence-rule.js";
import { writableAlarms } from "./reminder.js";
import {
	carryOverWholeDayDates,
	eventEndSchema,
	eventStartSchema,
	toEventDate,
} from "./whole-day-date.js";

interface UpdateEventInput {
	attendees?: string[] | undefined;
	calendarUrl: string;
	description?: string | undefined;
	end?: string | undefined;
	location?: string | undefined;
	organizer?: string | undefined;
	recurrenceRule?: RecurrenceRuleInput | undefined;
	reminderBefore?: string | null | undefined;
	start?: string | undefined;
	summary?: string | undefined;
	transparent?: boolean | null | undefined;
	uid: string;
	wholeDay?: boolean | undefined;
}

export const updateEventDefinition = {
	description:
		"Updates an existing event in the calendar specified by its URL. Only provided fields are changed. For a one-day full-day event, set `wholeDay` to true and set `start` and `end` to the same calendar day. Any update of an event with attendees rewrites them as bare addresses, dropping their names and replies (accepted/declined). For a recurring event (`recurring: true` in list_events) the uid names the whole series: the change applies to every occurrence, and a new `start` or `end` moves the series' first occurrence, so passing one occurrence's dates from list_events drops every earlier occurrence.",
	inputSchema: {
		calendarUrl: z.string(),
		description: z.string().optional(),
		end: eventEndSchema.optional(),
		location: z.string().optional(),
		organizer: emailAddressOrEmptySchema
			.optional()
			.describe(
				"Organizer email (no mailto:); pass to set or change ORGANIZER, or an empty string to remove it (only when the event has no attendees). Omit to leave it as stored."
			),
		recurrenceRule: recurrenceRuleSchema.optional(),
		reminderBefore: reminderBeforeSchema
			.nullable()
			.optional()
			.describe(
				"Display reminder before the event start, as ISO 8601 duration in weeks, days, hours, minutes or seconds (e.g. P3D, PT30M). Replaces the event's existing display reminders; email and audio reminders are kept. Pass null to remove the display reminders."
			),
		start: eventStartSchema.optional(),
		attendees: z
			.array(emailAddressSchema)
			.optional()
			.describe(
				"The complete new attendee list (no mailto:): it replaces the stored one, so get the current attendees from list_events and include everyone who should stay. An empty list removes all attendees. Omit to leave them as stored. Requires an organizer."
			),
		summary: z.string().optional(),
		transparent: transparentSchema
			.nullable()
			.optional()
			.describe(
				"Mark the event as free (true) or busy (false). Pass null to clear the free/busy status."
			),
		uid: z
			.string()
			.describe(
				"Unique identifier of the event to update (obtained from list_events)"
			),
		wholeDay: z
			.boolean()
			.optional()
			.describe("Update whether this is a whole-day event"),
	},
	name: "update_event",
	returns: "The unique ID of the updated event",
} as const;

type CustomFields = Record<string, string | string[]>;

// Merge organizer/attendees into the event's stored customFields (ts-caldav
// keeps properties it doesn't model there) without touching other fields.
// An empty organizer or attendee list removes the stored value.
function mergeSchedulingFields(
	stored: CustomFields | undefined,
	organizer: string | undefined,
	attendees: string[] | undefined
): CustomFields {
	const current = readScheduling(stored);
	const nextOrganizer = organizer ?? current.organizer;
	const nextAttendees = attendees ?? current.attendees;
	assertOrganizerForAttendees(nextOrganizer, nextAttendees);

	const { organizer: _organizer, attendee: _attendee, ...rest } = stored ?? {};
	return {
		...rest,
		...(nextOrganizer && { organizer: toCalAddress(nextOrganizer) }),
		...(nextAttendees.length > 0 && {
			attendee: nextAttendees.map(toCalAddress),
		}),
	};
}

// The scheduling fields, then TRANSP, applied to the stored customFields.
function nextCustomFields(
	stored: CustomFields | undefined,
	organizer: string | undefined,
	attendees: string[] | undefined,
	transparent: boolean | null | undefined
): CustomFields | undefined {
	const scheduled =
		organizer !== undefined || attendees !== undefined
			? mergeSchedulingFields(stored, organizer, attendees)
			: stored;
	return updatedCustomFields(scheduled, transparent) ?? scheduled;
}

export function registerUpdateEvent(accounts: Accounts, server: McpServer) {
	server.registerTool(
		updateEventDefinition.name,
		{
			description: updateEventDefinition.description,
			inputSchema: updateEventDefinition.inputSchema,
		},
		async (args: UpdateEventInput) => {
			const {
				uid,
				summary,
				start,
				end,
				wholeDay,
				description,
				location,
				recurrenceRule,
				reminderBefore,
				transparent,
				organizer,
				attendees,
			} = args;
			const { calendarUrl, client } = await accounts.forCalendar(
				args.calendarUrl
			);

			const href = hrefFor(calendarUrl, uid);

			const [existing] = await client.getEventsByHref(calendarUrl, [href]);
			if (!existing) {
				throw new Error(`Event not found: ${uid}`);
			}

			const effectiveWholeDay = wholeDay ?? existing.wholeDay;
			const alarms = updatedAlarms(
				existing.alarms && writableAlarms(existing.alarms),
				reminderBefore,
				summary ?? existing.summary
			);
			const customFields = nextCustomFields(
				existing.customFields,
				organizer,
				attendees,
				transparent
			);

			const updated = await client.updateEvent(calendarUrl, {
				...existing,
				// Dates the caller doesn't pass are carried over; reshape them so the
				// writer stores the same days. Explicit values below override these.
				...(effectiveWholeDay && carryOverWholeDayDates(existing)),
				...(summary !== undefined && { summary }),
				...(start !== undefined && {
					start: toEventDate(start, effectiveWholeDay),
				}),
				...(end !== undefined && {
					end: toEventDate(end, effectiveWholeDay),
				}),
				...(wholeDay !== undefined && { wholeDay }),
				...(description !== undefined && { description }),
				...(location !== undefined && { location }),
				...(recurrenceRule !== undefined && {
					recurrenceRule: toRecurrenceRule(recurrenceRule, effectiveWholeDay),
				}),
				...(alarms !== undefined && { alarms }),
				...(customFields !== undefined && { customFields }),
			});

			return {
				content: [{ text: updated.uid, type: "text" }],
			};
		}
	);
}
