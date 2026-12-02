import ICAL from "ical.js";
import type { Event } from "ts-caldav";

/**
 * Client side expansion of recurring events.
 *
 * A calendar-query with a time range returns every resource with an instance
 * in the range, but a server that does not expand answers with the master
 * component, so a series that began years ago is reported at its first
 * DTSTART. Open-Xchange (and so mailbox.org) ignores RFC 4791 `<C:expand>`
 * too, so the expansion happens here.
 *
 * It runs on the resource's own iCalendar data (`Event.ics`) through ical.js,
 * which applies the full RRULE, RDATE, EXDATE and the VTIMEZONE definitions.
 * The instants come out the way ts-caldav reads DTSTART, so occurrences and
 * the events ts-caldav returns compare as equals.
 */

/**
 * Stops a rule that would take too long to reach the window. The walk starts
 * at DTSTART, so this covers a daily series from 1972 onwards.
 */
const MAX_STEPS = 20_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * ts-caldav before 0.4.5 wrote UNTIL in ISO 8601 extended form, which ical.js
 * misreads. ts-caldav repairs it before parsing but hands `ics` over as
 * stored, so the same repair is needed here.
 */
const EXTENDED_UNTIL =
	/^(?<head>RRULE[^\r\n]*?;?UNTIL=)(?<date>\d{4}-\d{2}-\d{2})(?:T(?<time>\d{2}:\d{2}:\d{2})(?<utc>Z?))?/gmu;

interface UntilParts {
	date: string;
	head: string;
	time?: string;
	utc?: string;
}

export function normalizeUntil(ics: string): string {
	if (!ics.includes("UNTIL=")) {
		return ics;
	}
	return ics.replace(/\r?\n[ \t]/gu, "").replace(EXTENDED_UNTIL, (...args) => {
		const { date, head, time, utc } = args.at(-1) as UntilParts;
		const basic = date.replaceAll("-", "");
		return time === undefined
			? `${head}${basic}`
			: `${head}${basic}T${time.replaceAll(":", "")}${utc}`;
	});
}

export interface Occurrence {
	end: Date;
	/** The event whose details describe this occurrence: the series, or the
	 * replacement of this one instance. */
	event: Event;
	/** True when the occurrence belongs to a recurring series. */
	recurring: boolean;
	start: Date;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat | undefined>();

function formatterFor(tzid: string): Intl.DateTimeFormat | undefined {
	if (!zoneFormatters.has(tzid)) {
		let formatter: Intl.DateTimeFormat | undefined;
		try {
			formatter = new Intl.DateTimeFormat("en-US", {
				day: "numeric",
				hour: "numeric",
				hourCycle: "h23",
				minute: "numeric",
				month: "numeric",
				second: "numeric",
				timeZone: tzid,
				year: "numeric",
			});
		} catch {
			formatter = undefined;
		}
		zoneFormatters.set(tzid, formatter);
	}
	return zoneFormatters.get(tzid);
}

function wallClockMs(formatter: Intl.DateTimeFormat, instant: Date): number {
	const parts = formatter.formatToParts(instant);
	const part = (type: Intl.DateTimeFormatPartTypes) =>
		Number(parts.find((p) => p.type === type)?.value);
	return Date.UTC(
		part("year"),
		part("month") - 1,
		part("day"),
		part("hour"),
		part("minute"),
		part("second")
	);
}

/**
 * The instant a time denotes, read the way ts-caldav reads DTSTART: a TZID
 * that the resource carries no VTIMEZONE for is resolved by name, anything
 * else by ical.js (floating and whole-day values as local time).
 */
function toInstant(time: ICAL.Time, tzid: string | undefined): Date {
	const formatter =
		tzid && !time.isDate && time.zone === ICAL.Timezone.localTimezone
			? formatterFor(tzid)
			: undefined;
	if (!formatter) {
		return time.toJSDate();
	}
	const wall = Date.UTC(
		time.year,
		time.month - 1,
		time.day,
		time.hour,
		time.minute,
		time.second
	);
	let instant = wall - (wallClockMs(formatter, new Date(wall)) - wall);
	instant -= wallClockMs(formatter, new Date(instant)) - wall;
	return new Date(instant);
}

// RFC 4791 time-range overlap; an instant (zero duration) counts at its start.
function overlaps(
	start: Date,
	end: Date,
	windowStart: Date,
	windowEnd: Date
): boolean {
	if (end.getTime() > start.getTime()) {
		return start < windowEnd && end > windowStart;
	}
	return start >= windowStart && start < windowEnd;
}

const asListed = (event: Event): Occurrence => ({
	end: event.end,
	event,
	recurring:
		event.recurrenceId !== undefined ||
		event.recurrenceRule !== undefined ||
		(event.rdates?.length ?? 0) > 0,
	start: event.start,
});

function parseMaster(master: Event & { ics: string }): ICAL.Event | undefined {
	try {
		const root = new ICAL.Component(ICAL.parse(normalizeUntil(master.ics)));
		const component = root
			.getAllSubcomponents("vevent")
			.find(
				(vevent) =>
					vevent.getFirstPropertyValue("uid") === master.uid &&
					!vevent.hasProperty("recurrence-id")
			);
		return component ? new ICAL.Event(component) : undefined;
	} catch {
		// Calendar data ts-caldav could read but ical.js cannot is listed as is.
		return undefined;
	}
}

/**
 * The occurrences of one series that overlap the window, except the slots a
 * replacement stands in for. Undefined when the rule takes too many steps to
 * reach the window.
 */
function walkSeries(
	series: ICAL.Event,
	master: Event,
	replaced: ReadonlySet<number | undefined>,
	windowStart: Date,
	windowEnd: Date
): Occurrence[] | undefined {
	const { endTzid, startTzid } = master;
	const { duration } = series;
	const durationMs = Math.max(master.end.getTime() - master.start.getTime(), 0);
	// ical.js reads floating and whole-day times as UTC here; a day of margin
	// covers every zone offset before the exact comparison below.
	const lower = windowStart.getTime() - DAY_MS;
	const upper = windowEnd.getTime() + DAY_MS;

	const found: Occurrence[] = [];
	const iterator = series.iterator();
	for (let step = 0; step < MAX_STEPS; step += 1) {
		const next: ICAL.Time | ICAL.Period | null = iterator.next();
		if (!next) {
			return found;
		}
		// An RDATE can name a period, which carries its own end.
		const slot = next instanceof ICAL.Period ? next.start : next;
		const rough = slot.toUnixTime() * 1000;
		if (rough >= upper) {
			return found;
		}
		if (rough + durationMs < lower) {
			continue;
		}
		const start = toInstant(slot, startTzid);
		if (replaced.has(start.getTime())) {
			continue;
		}
		let endTime = slot.clone();
		if (next instanceof ICAL.Period) {
			endTime = next.getEnd();
		} else {
			endTime.addDuration(duration);
		}
		const end = toInstant(endTime, endTzid ?? startTzid);
		if (overlaps(start, end, windowStart, windowEnd)) {
			found.push({ end, event: master, recurring: true, start });
		}
	}
	return undefined;
}

/**
 * One series: the master and the replacements of single instances that the
 * server returned with it. Returns undefined when the series cannot be
 * walked, so the caller lists the events as the server sent them.
 */
function expandSeries(
	master: Event & { ics: string },
	replacements: readonly Event[],
	windowStart: Date,
	windowEnd: Date
): Occurrence[] | undefined {
	if (!(master.recurrenceRule || master.rdates?.length)) {
		return undefined;
	}
	const series = parseMaster(master);
	if (!series?.isRecurring()) {
		return undefined;
	}
	// A replacement stands in for the slot its RECURRENCE-ID names.
	const replaced = new Set(
		replacements.map((event) => event.recurrenceId?.getTime())
	);
	let found: Occurrence[] | undefined;
	try {
		found = walkSeries(series, master, replaced, windowStart, windowEnd);
	} catch {
		// A rule ical.js cannot walk lists the series as the server sent it,
		// rather than failing the whole calendar.
		return undefined;
	}
	if (!found) {
		return undefined;
	}
	// Without an RRULE, ical.js yields the RDATEs only, but DTSTART is always
	// the first instance (RFC 5545 3.8.5.2).
	const first = master.start.getTime();
	if (
		!(
			master.recurrenceRule ||
			replaced.has(first) ||
			found.some((o) => o.start.getTime() === first)
		) &&
		overlaps(master.start, master.end, windowStart, windowEnd)
	) {
		found.push({ ...asListed(master), recurring: true });
	}
	for (const replacement of replacements) {
		if (overlaps(replacement.start, replacement.end, windowStart, windowEnd)) {
			found.push(asListed(replacement));
		}
	}
	return found;
}

/**
 * Expands the events of a calendar query into the occurrences inside
 * `[windowStart, windowEnd)`, earliest first.
 *
 * A series arrives as a master with its rule plus one event per instance that
 * was moved or changed, all sharing a uid and carrying RECURRENCE-ID. Each
 * replacement is listed in place of the slot it stands in for. Events that do
 * not recur are listed as the server returned them.
 */
export function expandEvents(
	events: readonly Event[],
	windowStart: Date,
	windowEnd: Date
): Occurrence[] {
	// The events of one series come from one calendar resource (href).
	const resources = new Map<string, Event[]>();
	const out: Occurrence[] = [];
	for (const event of events) {
		if (!event.ics) {
			out.push(asListed(event));
			continue;
		}
		const key = `${event.href}\n${event.uid}`;
		const group = resources.get(key);
		if (group) {
			group.push(event);
		} else {
			resources.set(key, [event]);
		}
	}

	for (const group of resources.values()) {
		const master = group.find((event) => event.recurrenceId === undefined);
		const replacements = group.filter((event) => event !== master);
		const expanded =
			master?.ics === undefined
				? undefined
				: expandSeries(
						{ ...master, ics: master.ics },
						replacements,
						windowStart,
						windowEnd
					);
		out.push(...(expanded ?? group.map(asListed)));
	}

	return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}
