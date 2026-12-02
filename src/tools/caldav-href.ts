const SLASH = /[/\\]/u;
const LEADING_SLASHES = /^\/+/u;

/**
 * Builds the CalDAV object href (`<calendar>/<uid>.ics`) used to address a
 * single event or todo. Mirrors how ts-caldav stores objects, tolerating a
 * calendar URL with or without a trailing slash.
 */
export function hrefFor(calendarUrl: string, uid: string): string {
	// A slash would make the href point outside the calendar (`//host/x.ics` is
	// protocol-relative), and WHATWG URL parsing treats `\` like `/`.
	if (SLASH.test(uid)) {
		throw new Error(`Invalid uid ${uid}: it must not contain / or \\`);
	}
	const base = calendarUrl.endsWith("/") ? calendarUrl : `${calendarUrl}/`;
	return `${base}${uid}.ics`;
}

/**
 * Resolves a server-relative calendar href (as ts-caldav returns it) against
 * the configured base URL, so agents get a URL they can pass back verbatim
 * instead of guessing how to prefix it. Hrefs that are already absolute are
 * left as they are. Credentials in the base URL are dropped: the result is
 * shown to the LLM.
 */
export function toAbsoluteUrl(href: string, baseUrl: string | undefined) {
	if (!(href && baseUrl)) {
		return href;
	}
	try {
		const url = new URL(href, baseUrl);
		url.username = "";
		url.password = "";
		return url.toString();
	} catch {
		return href;
	}
}

/**
 * Inverse of `toAbsoluteUrl`: turns a calendar URL into the server-relative
 * path on the configured server. ts-caldav writes object hrefs into
 * calendar-multiget bodies verbatim, and not every server accepts absolute
 * URLs there, so tools hand it paths only. ts-caldav sends its credentials to
 * whatever host a URL names, so a URL must be on the configured server or on
 * the calendar home that server pointed to (kept absolute), anything else
 * throws, and a path never starts with `//`, which would name another host.
 */
export function toCalendarPath(
	calendarUrl: string,
	baseUrl: string | undefined,
	calendarHome?: string | null
) {
	if (!baseUrl) {
		return calendarUrl;
	}
	const base = new URL(baseUrl);
	let url: URL | undefined;
	try {
		url = new URL(calendarUrl, base);
	} catch {
		// Reported below like any URL off the configured server.
	}
	if (url) {
		url.pathname = `/${url.pathname.replace(LEADING_SLASHES, "")}`;
		if (url.origin === base.origin) {
			return `${url.pathname}${url.search}`;
		}
		if (calendarHome && url.origin === new URL(calendarHome, base).origin) {
			return url.toString();
		}
	}
	throw new Error(
		`${calendarUrl} is not on the configured CalDAV server. Call list_calendars and pass a calendar's url unchanged.`
	);
}
