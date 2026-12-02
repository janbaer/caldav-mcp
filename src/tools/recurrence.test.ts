import type { Event } from "ts-caldav";
import { CalDAVClient } from "ts-caldav";
import { describe, expect, it, vi } from "vitest";
import { expandEvents } from "./recurrence.js";

// Tests run in Europe/Berlin (vitest.config.ts), which is where whole-day and
// daylight saving mistakes show.

const BERLIN = [
	"BEGIN:VTIMEZONE",
	"TZID:Europe/Berlin",
	"BEGIN:DAYLIGHT",
	"TZOFFSETFROM:+0100",
	"TZOFFSETTO:+0200",
	"TZNAME:CEST",
	"DTSTART:19700329T020000",
	"RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
	"END:DAYLIGHT",
	"BEGIN:STANDARD",
	"TZOFFSETFROM:+0200",
	"TZOFFSETTO:+0100",
	"TZNAME:CET",
	"DTSTART:19701025T030000",
	"RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
	"END:STANDARD",
	"END:VTIMEZONE",
];

/** A calendar resource: one VEVENT per entry, each a list of properties. */
function resource(...vevents: string[][]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example Corp//Calendar//EN",
		...BERLIN,
		...vevents.flatMap((properties) => [
			"BEGIN:VEVENT",
			"DTSTAMP:20260101T000000Z",
			...(properties.some((p) => p.startsWith("SUMMARY:"))
				? []
				: ["SUMMARY:Test"]),
			...properties,
			"END:VEVENT",
		]),
		"END:VCALENDAR",
	].join("\r\n");
}

function multistatus(resources: string[]): string {
	const responses = resources.map(
		(ics, index) => `<d:response>
		<d:href>/f/test-calendar/event-${index}.ics</d:href>
		<d:propstat>
			<d:prop>
				<d:getetag>"etag-${index}"</d:getetag>
				<cal:calendar-data>${ics}</cal:calendar-data>
			</d:prop>
			<d:status>HTTP/1.1 200 OK</d:status>
		</d:propstat>
	</d:response>`
	);
	return `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
	${responses.join("\n")}
</d:multistatus>`;
}

/** Reads the resources through ts-caldav's own parser, HTTP stubbed. */
async function eventsFrom(...resources: string[]): Promise<Event[]> {
	const client = new CalDAVClient({
		auth: { password: "secret", type: "basic", username: "user" },
		baseUrl: "https://caldav.example.com",
	});
	vi.spyOn(client, "report").mockResolvedValue(multistatus(resources));
	return await client.getEvents("/f/test-calendar/");
}

async function expand(
	start: string,
	end: string,
	...resources: string[]
): Promise<string[]> {
	const events = await eventsFrom(...resources);
	return expandEvents(events, new Date(start), new Date(end)).map(
		(o) => `${o.start.toISOString()}/${o.end.toISOString()}`
	);
}

describe("expandEvents", () => {
	it("lists the occurrences of a series that began years earlier", async () => {
		const weekly = resource([
			"UID:weekly",
			"DTSTART;TZID=Europe/Berlin:20240910T140000",
			"DTEND;TZID=Europe/Berlin:20240910T150000",
			"RRULE:FREQ=WEEKLY;BYDAY=TU,TH",
		]);
		expect(
			await expand("2026-08-16T22:00:00Z", "2026-08-23T22:00:00Z", weekly)
		).toEqual([
			"2026-08-18T12:00:00.000Z/2026-08-18T13:00:00.000Z",
			"2026-08-20T12:00:00.000Z/2026-08-20T13:00:00.000Z",
		]);
		// 14:00 in Berlin stays 14:00 after the change to winter time.
		expect(
			await expand("2026-12-21T00:00:00Z", "2026-12-25T00:00:00Z", weekly)
		).toEqual([
			"2026-12-22T13:00:00.000Z/2026-12-22T14:00:00.000Z",
			"2026-12-24T13:00:00.000Z/2026-12-24T14:00:00.000Z",
		]);
	});

	it("keeps the last occurrence of a series bounded by a UTC UNTIL", async () => {
		expect(
			await expand(
				"2026-08-01T00:00:00Z",
				"2026-09-01T00:00:00Z",
				resource([
					"UID:until",
					"DTSTART;TZID=Europe/Berlin:20260807T143000",
					"DTEND;TZID=Europe/Berlin:20260807T153000",
					"RRULE:FREQ=WEEKLY;UNTIL=20260821T123000Z",
				])
			)
		).toEqual([
			"2026-08-07T12:30:00.000Z/2026-08-07T13:30:00.000Z",
			"2026-08-14T12:30:00.000Z/2026-08-14T13:30:00.000Z",
			"2026-08-21T12:30:00.000Z/2026-08-21T13:30:00.000Z",
		]);
	});

	it("keeps the last day of a whole-day series bounded by a date", async () => {
		expect(
			await expand(
				"2026-08-16T22:00:00Z",
				"2026-08-23T22:00:00Z",
				resource([
					"UID:days",
					"DTSTART;VALUE=DATE:20260817",
					"DTEND;VALUE=DATE:20260818",
					"RRULE:FREQ=DAILY;UNTIL=20260819",
				])
			)
		).toEqual([
			"2026-08-16T22:00:00.000Z/2026-08-17T22:00:00.000Z",
			"2026-08-17T22:00:00.000Z/2026-08-18T22:00:00.000Z",
			"2026-08-18T22:00:00.000Z/2026-08-19T22:00:00.000Z",
		]);
	});

	it("reads the extended-form UNTIL older ts-caldav versions wrote", async () => {
		expect(
			await expand(
				"2026-08-16T22:00:00Z",
				"2026-08-23T22:00:00Z",
				resource([
					"UID:legacy",
					"DTSTART:20260817T090000Z",
					"DTEND:20260817T100000Z",
					"RRULE:FREQ=DAILY;UNTIL=2026-08-18T09:00:00Z",
				])
			)
		).toEqual([
			"2026-08-17T09:00:00.000Z/2026-08-17T10:00:00.000Z",
			"2026-08-18T09:00:00.000Z/2026-08-18T10:00:00.000Z",
		]);
	});

	it("ends a whole-day occurrence at midnight on a daylight saving day", async () => {
		// 25 October 2026 has 25 hours in Berlin.
		expect(
			await expand(
				"2026-10-24T22:00:00Z",
				"2026-10-25T23:00:00Z",
				resource([
					"UID:daily",
					"DTSTART;VALUE=DATE:20261001",
					"DTEND;VALUE=DATE:20261002",
					"RRULE:FREQ=DAILY",
				])
			)
		).toEqual(["2026-10-24T22:00:00.000Z/2026-10-25T23:00:00.000Z"]);
	});

	it("walks a UTC series in UTC across a daylight saving change", async () => {
		expect(
			await expand(
				"2026-10-20T00:00:00Z",
				"2026-11-01T00:00:00Z",
				resource([
					"UID:utc",
					"DTSTART:20261016T123000Z",
					"DTEND:20261016T133000Z",
					"RRULE:FREQ=WEEKLY",
				])
			)
		).toEqual([
			"2026-10-23T12:30:00.000Z/2026-10-23T13:30:00.000Z",
			"2026-10-30T12:30:00.000Z/2026-10-30T13:30:00.000Z",
		]);
	});

	it("drops an occurrence cancelled by a UTC EXDATE", async () => {
		expect(
			await expand(
				"2026-08-17T00:00:00Z",
				"2026-08-31T00:00:00Z",
				resource([
					"UID:exdate",
					"DTSTART;TZID=Europe/Berlin:20260807T143000",
					"DTEND;TZID=Europe/Berlin:20260807T153000",
					"RRULE:FREQ=WEEKLY",
					"EXDATE:20260821T123000Z",
				])
			)
		).toEqual(["2026-08-28T12:30:00.000Z/2026-08-28T13:30:00.000Z"]);
	});

	it("applies every part of the rule, BYSETPOS included", async () => {
		// The first weekday of each month.
		expect(
			await expand(
				"2026-08-01T00:00:00Z",
				"2026-11-01T00:00:00Z",
				resource([
					"UID:setpos",
					"DTSTART;TZID=Europe/Berlin:20260803T090000",
					"DTEND;TZID=Europe/Berlin:20260803T100000",
					"RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1",
				])
			)
		).toEqual([
			"2026-08-03T07:00:00.000Z/2026-08-03T08:00:00.000Z",
			"2026-09-01T07:00:00.000Z/2026-09-01T08:00:00.000Z",
			"2026-10-01T07:00:00.000Z/2026-10-01T08:00:00.000Z",
		]);
	});

	it("lists an RDATE inside the window of an event that began before it", async () => {
		expect(
			await expand(
				"2026-08-17T00:00:00Z",
				"2026-08-24T00:00:00Z",
				resource([
					"UID:rdate",
					"DTSTART:20260105T100000Z",
					"DTEND:20260105T110000Z",
					"RDATE:20260821T100000Z",
				])
			)
		).toEqual(["2026-08-21T10:00:00.000Z/2026-08-21T11:00:00.000Z"]);
	});

	it("keeps DTSTART as the first instance of an RDATE-only series", async () => {
		expect(
			await expand(
				"2026-12-01T00:00:00Z",
				"2026-12-10T00:00:00Z",
				resource([
					"UID:rdates",
					"DTSTART;TZID=Europe/Berlin:20261201T090000",
					"DTEND;TZID=Europe/Berlin:20261201T100000",
					"RDATE;TZID=Europe/Berlin:20261203T150000",
				])
			)
		).toEqual([
			"2026-12-01T08:00:00.000Z/2026-12-01T09:00:00.000Z",
			"2026-12-03T14:00:00.000Z/2026-12-03T15:00:00.000Z",
		]);
	});

	it("lists an RDATE period with its own end", async () => {
		expect(
			await expand(
				"2026-01-01T00:00:00Z",
				"2026-01-10T00:00:00Z",
				resource([
					"UID:period",
					"DTSTART:20260101T100000Z",
					"DTEND:20260101T110000Z",
					"RRULE:FREQ=WEEKLY;COUNT=1",
					"RDATE;VALUE=PERIOD:20260105T150000Z/20260105T180000Z",
				])
			)
		).toEqual([
			"2026-01-01T10:00:00.000Z/2026-01-01T11:00:00.000Z",
			"2026-01-05T15:00:00.000Z/2026-01-05T18:00:00.000Z",
		]);
	});

	it("lists a series it cannot reach in time as the server sent it", async () => {
		const events = await eventsFrom(
			resource([
				"UID:hourly",
				"DTSTART:19900101T000000Z",
				"DTEND:19900101T001500Z",
				"RRULE:FREQ=HOURLY",
			])
		);
		const occurrences = expandEvents(
			events,
			new Date("2026-08-17T00:00:00Z"),
			new Date("2026-08-18T00:00:00Z")
		);
		expect(
			occurrences.map((o) => [o.start.toISOString(), o.recurring])
		).toEqual([["1990-01-01T00:00:00.000Z", true]]);
	});

	it("lists a moved occurrence once, at its new time", async () => {
		const series = resource(
			[
				"UID:moved",
				"DTSTART;TZID=Europe/Berlin:20260807T143000",
				"DTEND;TZID=Europe/Berlin:20260807T151500",
				"RRULE:FREQ=WEEKLY",
			],
			[
				"UID:moved",
				// A UTC RECURRENCE-ID, as RFC 4791 servers write it.
				"RECURRENCE-ID:20260821T123000Z",
				"DTSTART;TZID=Europe/Berlin:20260821T170000",
				"DTEND;TZID=Europe/Berlin:20260821T174500",
				"SUMMARY:Moved",
			],
			[
				"UID:moved",
				// Moved from the following week into this one.
				"RECURRENCE-ID;TZID=Europe/Berlin:20260828T143000",
				"DTSTART;TZID=Europe/Berlin:20260819T090000",
				"DTEND;TZID=Europe/Berlin:20260819T094500",
			]
		);
		const events = await eventsFrom(series);
		const occurrences = expandEvents(
			events,
			new Date("2026-08-16T22:00:00Z"),
			new Date("2026-08-23T22:00:00Z")
		);
		expect(
			occurrences.map((o) => [
				o.start.toISOString(),
				o.event.summary,
				o.recurring,
			])
		).toEqual([
			["2026-08-19T07:00:00.000Z", "Test", true],
			["2026-08-21T15:00:00.000Z", "Moved", true],
		]);
	});

	it("keeps an occurrence still running when the window opens", async () => {
		expect(
			await expand(
				"2026-08-21T00:00:00Z",
				"2026-08-22T00:00:00Z",
				resource([
					"UID:night",
					"DTSTART:20260801T230000Z",
					"DTEND:20260802T010000Z",
					"RRULE:FREQ=DAILY",
				])
			)
		).toEqual([
			"2026-08-20T23:00:00.000Z/2026-08-21T01:00:00.000Z",
			"2026-08-21T23:00:00.000Z/2026-08-22T01:00:00.000Z",
		]);
	});

	it("resolves a TZID the resource has no VTIMEZONE for by name", async () => {
		const ics = resource([
			"UID:named",
			"DTSTART;TZID=America/New_York:20260803T090000",
			"DTEND;TZID=America/New_York:20260803T100000",
			"RRULE:FREQ=WEEKLY",
		]);
		expect(
			await expand("2026-11-02T00:00:00Z", "2026-11-03T00:00:00Z", ics)
		).toEqual(["2026-11-02T14:00:00.000Z/2026-11-02T15:00:00.000Z"]);
	});

	it("lists events that do not recur as the server returned them", async () => {
		// The server's time-range filter already decided these overlap.
		const events = await eventsFrom(
			resource([
				"UID:conference",
				"DTSTART:20260820T090000Z",
				"DTEND:20260822T090000Z",
			]),
			resource([
				"UID:lunch",
				"DTSTART:20260821T120000Z",
				"DTEND:20260821T130000Z",
			])
		);
		const occurrences = expandEvents(
			events,
			new Date("2026-08-21T00:00:00Z"),
			new Date("2026-08-22T00:00:00Z")
		);
		expect(occurrences.map((o) => [o.event.uid, o.recurring])).toEqual([
			["conference", false],
			["lunch", false],
		]);
	});

	it("lists an event without calendar data as it is", () => {
		const event = {
			end: new Date("2026-08-21T13:00:00Z"),
			etag: "",
			href: "",
			start: new Date("2026-08-21T12:00:00Z"),
			summary: "Mock",
			uid: "mock",
		} as Event;
		expect(
			expandEvents(
				[event],
				new Date("2026-09-01T00:00:00Z"),
				new Date("2026-09-02T00:00:00Z")
			)
		).toEqual([
			{ end: event.end, event, recurring: false, start: event.start },
		]);
	});

	it("sorts occurrences of several series by start", async () => {
		expect(
			await expand(
				"2026-08-17T00:00:00Z",
				"2026-08-19T00:00:00Z",
				resource([
					"UID:late",
					"DTSTART:20260801T150000Z",
					"DTEND:20260801T160000Z",
					"RRULE:FREQ=DAILY",
				]),
				resource([
					"UID:early",
					"DTSTART:20260801T080000Z",
					"DTEND:20260801T090000Z",
					"RRULE:FREQ=DAILY",
				])
			)
		).toEqual([
			"2026-08-17T08:00:00.000Z/2026-08-17T09:00:00.000Z",
			"2026-08-17T15:00:00.000Z/2026-08-17T16:00:00.000Z",
			"2026-08-18T08:00:00.000Z/2026-08-18T09:00:00.000Z",
			"2026-08-18T15:00:00.000Z/2026-08-18T16:00:00.000Z",
		]);
	});
});
