import { PACKAGE_VERSION } from "./version.js";
import { errorSummary } from "./betanyc-tools.js";

const BASE_URL = "https://data.cityofnewyork.us";
const DATASET_ID = "dg92-zbpx";

/**
 * Notices come from the NYC Open Data "City Record Online" dataset
 * (dg92-zbpx). Rows are passed through to clients as JSON without
 * field-level access; known fields for reference:
 * request_id, start_date, end_date, agency_name,
 * type_of_notice_description, category_description, short_title,
 * selection_method_description, section_name,
 * special_case_reason_description, pin, due_date, address_to_request,
 * contact_name, contact_phone, email, contract_amount, contact_fax,
 * additional_description_1..3, vendor_name, vendor_address,
 * document_links, event_date, building_name, street_address_1,
 * street_address_2, city, state, zip_code, other_info_1.
 * other_info_1, on solicitations, is free text; in about 4 of 10 rows that have it, it holds
 * "Date/Time - YYYY-MM-DD HH:MM:SS", the PRE-BID MEETING time, not the deadline. Never read it
 * as a due date. event_date and additional_description_3 do not appear on solicitations.
 */
export type CityRecordNotice = Record<string, string>;

/**
 * All distinct type_of_notice_description values in the dataset.
 * Live-verified 2026-07-06 via
 * `$select=type_of_notice_description,count(1)&$group=type_of_notice_description`:
 * exactly these 10 values exist (plus ~956k rows with a null type).
 */
export const NOTICE_TYPES = [
  "Solicitation",
  "Award",
  "Intent to Award",
  "Intent to Negotiate",
  "Public Hearings",
  "Public Comment",
  "Meeting",
  "Notice",
  "Vendor List",
  "Sale",
] as const;

export type NoticeType = (typeof NOTICE_TYPES)[number];

/**
 * Escape a value for embedding in a single-quoted SoQL string literal.
 * Single quotes are escaped by doubling per SQL rules
 * (https://dev.socrata.com/docs/datatypes/text.html).
 */
export function soqlString(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * The clock and the wait every tool call uses. Tests replace `now` and `sleep` (for example with
 * `t.mock.method(clock, "now", ...)`) to fix "now" or to run the retry budget without waiting.
 */
export const clock = {
  now: (): number => Date.now(),
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
};

/** Today's date (YYYY-MM-DD) in America/New_York, regardless of host timezone. */
export function nyToday(now: Date = new Date(clock.now())): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);
}

const NY_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/**
 * The date and time in New York as a floating timestamp, the form the dataset uses for
 * due_date ("2026-11-18T10:00:00.000": New York wall-clock time, no zone). Daylight saving is
 * the time zone database's job, so 2:30 a.m. on a spring-forward day never appears.
 */
export function nyNow(now: Date = new Date(clock.now())): string {
  const p = Object.fromEntries(NY_PARTS.formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000`;
}

// Polite requests to NYC Open Data (issue #22). One query per tool call, no background
// polling and no cache: every answer is live. (Two tools can send more: see below.) Each request has a timeout and an identifying
// User-Agent, and a 429 or 5xx is retried at most twice, honoring Retry-After
// (Socrata throttles with 429: https://dev.socrata.com/docs/response-codes.html).
// The optional app token goes in the X-App-Token header, which Socrata calls "the preferred
// method" for SODA 2.x (https://dev.socrata.com/docs/app-tokens.html), never in the URL (#26).
// There is no cache. get_open_solicitations can make two requests in a call, and
// a search_notices of several words up to three (searchNotices): one after the other, never at once, sharing one time budget (CALL_BUDGET_MS).
export const USER_AGENT = `nyc-record-mcp/${PACKAGE_VERSION} (+https://github.com/BetaNYC/nyc-record-mcp)`;
export const REQUEST_TIMEOUT_MS = 30_000;
/** Full-text search ($q) gets longer, with a written reason: on 2026-11-18, $q queries on this
 * dataset (about a million rows) took 8.9 s for "parks" but 29 s, 35 s and over 120 s for
 * "City Environmental Quality Review Fee", with or without the :id tie-break, so 30 s cut off
 * searches NYC Open Data would have answered. The other tools filter on columns and stay at 30 s. */
export const SEARCH_TIMEOUT_MS = 60_000;
export const MAX_RETRIES = 2;
const MAX_WAIT_MS = 10_000;
/** The most time one tool call may spend on NYC Open Data, across every try and wait. Without
 * it, search_notices could take about 200 s (three 60 s tries plus waits). A try's timeout is
 * cut to what is left of this, and no retry starts once it is spent. */
export const CALL_BUDGET_MS = 90_000;

/** A failure talking to NYC Open Data: `message` is a plain sentence saying what to try, `body`
 * is what the API said (Socrata puts the useful diagnostic, e.g. malformed SoQL, there). */
export class UpstreamError extends Error {
  constructor(message: string, readonly body?: string) {
    super(message);
    this.name = "UpstreamError";
  }
}

/** Wait before retry `attempt` (1-based): Retry-After in seconds or as an HTTP-date
 * (RFC 9110 § 10.2.3), else 1 s then 2 s; never more than 10 s. */
export function retryWaitMs(retryAfter: string | null, attempt: number, now = Date.now()): number {
  const backoff = 1000 * 2 ** (attempt - 1);
  const v = retryAfter?.trim() ?? "";
  if (/^\d+$/.test(v)) return Math.min(Number(v) * 1000, MAX_WAIT_MS);
  const at = v ? Date.parse(v) : NaN;
  return Math.min(Number.isFinite(at) ? Math.max(at - now, 0) : backoff, MAX_WAIT_MS);
}

function failure(status: number): string {
  if (status === 400) return "NYC Open Data rejected the query (HTTP 400). Check the search words, agency name or dates, and try again.";
  if (status === 414) return "The search is too long for NYC Open Data (HTTP 414). Use fewer words.";
  if (status === 429) return "NYC Open Data is limiting requests right now (HTTP 429), even after waiting. Try again in a minute; setting SOCRATA_APP_TOKEN raises the limit.";
  if (status >= 500) return `NYC Open Data had a server error (HTTP ${status}), even after retrying. Try again in a few minutes.`;
  return `NYC Open Data answered with HTTP ${status}. Try again, or check the dataset at https://data.cityofnewyork.us/d/${DATASET_ID}.`;
}

const NOT_A_LIST = `NYC Open Data answered, but not with the list of notices this server expects. Try again in a minute; if it keeps happening, check the dataset at https://data.cityofnewyork.us/d/${DATASET_ID}.`;

function timedOut(seconds: number, budget: boolean): string {
  const what = budget
    ? `did not answer within this call's ${seconds}-second limit (counting every try)`
    : `did not answer within ${seconds} seconds`;
  return `NYC Open Data ${what}. Try again in a minute, or narrow the question: a shorter search, or get_notices_by_agency, get_notices_by_type or get_notices_by_date_range, which are faster than a full-text search.`;
}

/** Read a 200 answer: it must be JSON and a list. Anything else is a plain UpstreamError. */
async function readRows(res: Response): Promise<CityRecordNotice[]> {
  const text = await res.text();
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new UpstreamError(`${NOT_A_LIST} (The answer was not JSON.)`, text);
  }
  if (!Array.isArray(rows)) throw new UpstreamError(`${NOT_A_LIST} (The answer was JSON, but not a list.)`, text);
  return rows as CityRecordNotice[];
}

async function sodaFetch(
  params: Record<string, string>,
  timeoutMs = REQUEST_TIMEOUT_MS,
  deadline = clock.now() + CALL_BUDGET_MS
): Promise<CityRecordNotice[]> {
  const url = new URL(`${BASE_URL}/resource/${DATASET_ID}.json`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  const appToken = process.env.SOCRATA_APP_TOKEN;
  if (appToken) headers["X-App-Token"] = appToken;

  for (let attempt = 1; ; attempt++) {
    const left = deadline - clock.now();
    if (left <= 0) throw new UpstreamError(timedOut(CALL_BUDGET_MS / 1000, true));
    const budgetBound = left < timeoutMs;
    let res: Response;
    try {
      // The signal also bounds reading the body, so a body that stalls is a timeout too.
      res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, left))) });
      if (res.ok) return await readRows(res);
    } catch (err) {
      if (err instanceof UpstreamError) throw err;
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new UpstreamError(timedOut((budgetBound ? CALL_BUDGET_MS : timeoutMs) / 1000, budgetBound));
      }
      throw new UpstreamError("Could not reach NYC Open Data (a network error, not an answer from the API). Check the connection and try again.");
    }
    if (attempt <= MAX_RETRIES && (res.status === 429 || res.status >= 500)) {
      const wait = retryWaitMs(res.headers.get("retry-after"), attempt);
      if (clock.now() + wait < deadline) {
        await res.body?.cancel().catch(() => {});
        await clock.sleep(wait);
        continue;
      }
    }
    const body = await res.text().catch(() => "");
    throw new UpstreamError(failure(res.status), body);
  }
}

/** The source every answer names (issue #23). Same values as DATA-SOURCES.json, which a test checks. */
export const SOURCE = {
  sourceName: "City Record Online",
  publisher: "NYC Department of Citywide Administrative Services",
  sourceUrl: `${BASE_URL}/d/${DATASET_ID}`,
} as const;

/**
 * The link to one notice (#52), made by BetaNYC from its request_id. Checked by hand 2026-12-30:
 * City Record Online has a page per request ID for notices from 2003, 2024 and 2026 (11-digit IDs
 * starting with the year). Changes in Personnel listings have small IDs (2 to 1007744 that day, all
 * 985,239 of them, no duplicates) and no page there (it redirects), so they link to their own row on
 * NYC Open Data. Null when a row has no usable request_id.
 */
export function noticeLink(requestId: unknown): string | null {
  const id = String(requestId ?? "");
  if (/^20\d{9}$/.test(id)) return `https://a856-cityrecord.nyc.gov/RequestDetail/${id}`;
  return /^\d+$/.test(id) ? `${BASE_URL}/resource/${DATASET_ID}.json?request_id=${id}` : null;
}

/** One page of notices: the rows asked for, and whether more match after them (#25). */
export interface NoticePage {
  notices: CityRecordNotice[];
  offset: number;
  more: boolean;
  /** How a search of several words matched and ordered its notices, and anything it could not search. */
  searchNote?: string;
}

/**
 * Ask for one row more than `limit` to learn whether more match without a second count query.
 * `:id` breaks ties in the order so paging with $offset is stable: Socrata says "if you're
 * paging, make sure you provide an $order clause or at a minimum $order=:id"
 * (https://dev.socrata.com/docs/queries/order, https://dev.socrata.com/docs/queries/offset).
 */
async function page(
  query: { select?: string; where?: string; q?: string; order: string; timeoutMs?: number },
  limit: number,
  offset: number,
  deadline?: number
): Promise<NoticePage> {
  const params: Record<string, string> = {
    $order: `${query.order},:id`,
    $limit: String(limit + 1),
    $offset: String(offset),
  };
  if (query.select) params.$select = query.select;
  if (query.where) params.$where = query.where;
  if (query.q) params.$q = query.q;
  const rows = await sodaFetch(params, query.timeoutMs ?? (query.q ? SEARCH_TIMEOUT_MS : REQUEST_TIMEOUT_MS), deadline);
  return { notices: rows.slice(0, limit), offset, more: rows.length > limit };
}

/** The columns a search of several words reads: every text column a reader would search by. Not
 * printout_1 to 3, the print edition's copy of the same notice. */
const NOTICE_FIELDS = [
  "agency_name", "short_title", "type_of_notice_description", "section_name", "category_description",
  "selection_method_description", "special_case_reason_description", "pin", "additional_description_1",
  "additional_description_2", "additional_description_3", "other_info_1", "other_info_2", "other_info_3",
  "vendor_name", "vendor_address", "contact_name", "contact_phone", "email", "address_to_request",
  "building_name", "street_address_1", "street_address_2", "city", "state", "zip_code",
];
/** The only text columns a Changes in Personnel listing fills (checked on all 985,239, 2026-12-30). */
const PERSONNEL_FIELDS = ["agency_name", "short_title", "section_name", "additional_description_1"];
/** Our own computed columns: the searched text, upper case, and the same with every WORD_STARTS character
 * as a space. Taken off the rows before they are answered. */
const SEARCH_TEXT = "our_text";
const SEARCH_WORDS = "our_words";

/** Changes made to the searched text only, never to a notice, so that one way of writing something finds
 * the others. SoQL has `replace` but no pattern replace (checked live 2026-12-30). In this order:
 * - every `<` becomes `~`: NYC Open Data answers HTTP 403 to a request with whole tags in it;
 * - the formatting tags (HTML) used inside a line go, with no space left, as a reader sees it: "174<sup>th</sup>"
 *   is 174th and "1-</span>646" is 1-646. An opening <span>
 *   stays here and is taken out by PHRASE_CHANGES;
 * - so does the common formatting code (HTML) that holds a word someone would search: the first ten notices
 *   for "Black owned" all matched `color:black`. onlyInHtml() names what rarer code matches;
 * - every space, tab or line break, however many, is one space;
 * - an apostrophe, a dash and the City's broken character (U+001A, a lost quote or dash) are all `-`. */
const NOTICE_CHANGES: [string, string][] = [
  ["<", "~"],
  ...["SUP>", "STRONG>", "EM>", "U>"].flatMap((tag) => [`~${tag}`, `~/${tag}`]).concat("~/SPAN>").map((tag): [string, string] => [tag, ""]),
  ...["'COLOR:BLACK", "PX SOLID BLACK", "'BACKGROUND-COLOR:WHITE", "'FONT-FAMILY:&QUOT;NEW CENTURY SCHOOLBOOK&QUOT;",
    "'FONT-FAMILY:TIMES NEW ROMAN,TIMES", "'FONT-FAMILY:", "'TEXT-ALIGN:CENTER", "~BR>",
    "&NBSP;", "\u00a0", "\t", "\r", "\n",
  ].map((code): [string, string] => [code, " "]),
  [" ".repeat(9), " "], ["   ", " "], ["  ", " "], ["  ", " "], ["&AMP;", "&"],
  ...["&RSQUO;", "\u001a", "'", "\u2018", "\u2019", "\u2013", "\u2014"].map((mark): [string, string] => [mark, "-"]),
];
const changed = (text: string, changes: [string, string][]): string => changes.reduce((t, [from, to]) => t.replaceAll(from, to), text);

/** Every <span> style in eval/fixtures (2026-12-30). */
const INLINE_STYLES = [
  ...["12PT", "11PT", "9.0PT", "10.0PT", "10.5PT", "11.0PT", "12PX", "13.3333PX", "14PX", "10PT", "12.0PT", "16PX"].map((size) => `FONT-SIZE:${size}`),
  ...["ARIAL", "CALIBRI", "APTOS", "ARIAL,HELVETICA"].map((font) => `FONT-FAMILY:${font},SANS-SERIF`),
  ...["&QUOT;NEW CENTURY SCHOOLBOOK&QUOT;", "&QUOT;TIMES NEW ROMAN&QUOT;", "&QUOT;CAMBRIA&QUOT;", "TIMES NEW ROMAN,TIMES", "GEORGIA"].map((font) => `FONT-FAMILY:${font},SERIF`),
  "COLOR:BLACK", "COLOR:#3F4254", "COLOR:#000000", "BACKGROUND-COLOR:WHITE",
];
/** Changes made to the searched text once more to see if it has the exact phrase, so that an opening <span> inside a
 * phrase does not hide it. Only in the order, and only for a matching notice that has such a tag: done
 * for all 130,000, they took "Black owned" from 4 s to 24 s (live, 2026-12-30), and for all that match
 * "October 15" 26 s. `>` and `=` become `~`, as a request
 * with text such as `STYLE=` and `->` in it got HTTP 403, and a tag's start is cut to keep the request short. */
const TAG_MARKS: [string, string][] = [[">", "~"], ["=", "~"]];
const TAG_START: [string, string][] = [...TAG_MARKS, ["~SPAN STYLE", "~"]];
const PHRASE_CHANGES: [string, string][] = [
  ...TAG_START, ["~SPAN~", ""],
  ...[...new Set(INLINE_STYLES.map((style) => changed(`<SPAN STYLE='${style}'>`, [...NOTICE_CHANGES, ...TAG_START])))].map((tag): [string, string] => [tag, ""]),
  ["  ", " "],
];
/** The only ones a Changes in Personnel listing needs (checked on all 985,239, 2026-12-30). */
const PERSONNEL_CHANGES: [string, string][] = [["\t", " "], ["\u001a", "-"], ["'", "-"]];

/** The searched text as one SoQL expression, upper case. ` ~ ` between the columns keeps a phrase from
 * running from the end of one into the next. */
const searchText = (fields: string[]): string =>
  replaces(`upper(' ' || ${fields.map((f) => `coalesce(${f},'')`).join(" || ' ~ ' || ")})`, fields === NOTICE_FIELDS ? NOTICE_CHANGES : PERSONNEL_CHANGES);

const replaces = (expression: string, changes: [string, string][]): string =>
  changes.reduce((text, [from, to]) => `replace(${text},'${soqlString(from)}','${to}')`, expression);

/** The same for what was typed. U+FFFD is how an answer shows the broken character. */
const plain = (typed: string): string => typed.replace(/['\u2018\u2019\u2013\u2014\u001a\ufffd]/g, "-").replaceAll("<", "~");

/** Quotation marks and other punctuation around a word or a phrase. */
const OUTER_MARKS = /^[^\p{L}\p{N}%_]+|[^\p{L}\p{N}%_]+$/gu;

/** The words of a query, upper case, without quotation marks or the punctuation around each word. A `%`
 * or `_` stays: "100% construction" must not find every 100. */
export function searchWords(query: string): string[] {
  const words = query.toUpperCase().split(/[\s<]+/).map((w) => w.replace(OUTER_MARKS, "")).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return [...new Set(words)];
}

/** Text for inside a `like` pattern: `%` and `_` typed in a search mean themselves (`\\%` checked live
 * 2026-12-30), so "OP_N DATA" does not find "OPEN DATA". */
const likeText = (s: string): string => soqlString(plain(s).replace(/[\\%_]/g, "\\$&"));

/** What can stand before a word, after the changes above: every such character found before a short word in
 * the 501 notices of eval/fixtures (2026-12-30), and the usual punctuation. Not `~`, which was `<`: "Li Wu"
 * would match the HTML tag <li> of any list. */
const WORD_STARTS = [...' -(>/,;:.$@#+&*)?![_`"\u00a7\u201c\u201d\u2022'];

const STARTS_TO_SPACE = WORD_STARTS.filter((c) => c !== " ").map((c): [string, string] => [c, " "]);
/** The two computed columns, for $select. The second is made once, not one test per character for each short
 * word: those took "NYC RFP for a new bid in NY 10" 42 s, this 11 s (live, 2026-12-31, one try each).
 * "S/A" is "S A" here, so a notice with "S/A" anywhere and "S A" as words also matches. */
const computed = (fields: string[]): string =>
  `${searchText(fields)} as ${SEARCH_TEXT},${replaces(SEARCH_TEXT, STARTS_TO_SPACE)} as ${SEARCH_WORDS}`;

const singular = (word: string): string => (word.length > 4 ? word.replace(/['\u2019]S$|(?<=[^S])S$/, "") : word);

/** What is left of formatting tags and character codes in the searched text. Only known ones: "AT&T; renewal"
 * and "<bids@example.com>" are text. */
const HTML_LEFT =
  /~\/?(?:A|B|BR|COL|COLGROUP|DIV|EM|FONT|H[1-6]|HR|I|IMG|LI|OL|P|S|SPAN|STRIKE|STRONG|SUB|SUP|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|U|UL)(?:\s+[\w:-]+\s*=[^~>]*)?\s*\/?>|&(?:#\d+|#X[\dA-F]+|QUOT|LT|GT|APOS|[LR][SD]QUO|[NM]DASH|BULL|SECT|HELLIP|MIDDOT);/g;

/** True when a notice seems to match only through its HTML. Dropping the row here would break paging, so
 * the answer names these notices instead. Same text and word rules as the search. */
function onlyInHtml(notice: CityRecordNotice, words: string[]): boolean {
  const text = changed(` ${NOTICE_FIELDS.map((f) => notice[f] ?? "").join(" ~ ")}`.toUpperCase(), NOTICE_CHANGES).replace(/~SPAN(?: [^~>]*)?>/g, "").replace(HTML_LEFT, " ");
  return !words.map((w) => plain(singular(w))).every((w) => text.includes(w) && (w.length > 3 || changed(text, STARTS_TO_SPACE).includes(` ${changed(w, STARTS_TO_SPACE)}`)));
}

/** All the words' tests. The plain ones go first: they rule out most rows before the word-start
 * tests of each short word, which made "Li Wu" run past 60 s. `plurals`: a plural also finds its
 * singular; off for personnel listings, where "James" would find "Jamel". */
function wordTests(words: string[], plurals: boolean): string {
  const stems = plurals ? words.map(singular) : words;
  const short = stems.filter((w) => w.length <= 3);
  return [...short.map((w) => `${SEARCH_TEXT} like '%${likeText(w)}%'`), ...stems.filter((w) => w.length > 3).concat(short).map(wordTest)].join(" AND ");
}

/** One word's test. A word of 3 letters or fewer, after any plural ending is dropped ("Men's"), must
 * start a word, or "art" would match "department".
 * ponytail: a longer word also matches inside a longer one, and a plural is matched by dropping its
 * final s, or 's ("hearings" finds "hearing", but "cities" does not find "city"). SoQL has no word match
 * outside $q; use $q again if NYC Open Data makes it fast. */
function wordTest(word: string): string {
  if (word.length > 3) return `${SEARCH_TEXT} like '%${likeText(word)}%'`;
  return `${SEARCH_WORDS} like '% ${likeText(changed(plain(word), STARTS_TO_SPACE))}%'`;
}

/**
 * One word goes to Socrata's full-text search ($q), unless it has the U+FFFD an answer shows for a broken character. Several words do not (#43): $q took 49 s for
 * "open data" on 2026-12-30 and over 60 s for "City Environmental Quality Review Fee", in NYC Open
 * Data and not here, and it matches the words anywhere, so notices about neither came first.
 * Instead `like` asks for every word, in two steps. First every notice that is not a Changes in
 * Personnel listing (about 130,000, 1 to 4 s): those with the exact phrase, then the rest, each
 * newest first. Personnel listings (985,239, 1 to 44 s; $q timed out on the same names) come after them, newest first, and are
 * asked for only when the other notices do not fill the page. Asked together, they took up to 60 s.
 */
export async function searchNotices(query: string, limit = 25, offset = 0): Promise<NoticePage> {
  const words = searchWords(query);
  if (words.length < 2 && !(words.length && query.includes("\ufffd"))) return page({ q: query, order: "start_date DESC" }, limit, offset);
  const deadline = clock.now() + CALL_BUDGET_MS;
  const phrase = query.toUpperCase().replace(/["\u201c\u201d]/g, " ").replace(OUTER_MARKS, "").replace(/\s+/g, " ");
  const search = async (section: string, fields: string[], plurals: boolean, order: string, n: number, skip: number) => {
    const found = await page(
      {
        select: `*,${computed(fields)}`,
        where: `${section} AND ${wordTests(words, plurals)}`,
        order,
        timeoutMs: SEARCH_TIMEOUT_MS,
      },
      n,
      skip,
      deadline
    );
    return { ...found, notices: found.notices.map(({ [SEARCH_TEXT]: _text, [SEARCH_WORDS]: _words, ...city }) => city) };
  };
  const NOT_PERSONNEL = "(section_name is null OR section_name!='Changes in Personnel')";
  const order =
    `case(${SEARCH_TEXT} like '%${likeText(phrase)}%',1,${SEARCH_TEXT} not like '%~SPAN%',0,` +
    `${replaces(SEARCH_TEXT, PHRASE_CHANGES)} like '%${likeText(changed(phrase, TAG_MARKS))}%',1,true,0) DESC,start_date DESC`;
  const first = await search(NOT_PERSONNEL, NOTICE_FIELDS, true, order, limit, offset);
  const hidden = first.notices.filter((n) => onlyInHtml(n, words)).map((n) => n.request_id);
  const searchNote =
    (hidden.length ? `These seem to match only through formatting code (HTML) in their text, not words a reader sees, so check them before counting them as about the search: ${hidden.join(", ")}. ` : "") +
    "Every notice here has every word of the search; a word can match inside a longer word, and a plural can match its singular. Notices with the exact phrase come first, then the rest, each newest first. Changes in Personnel listings come after all other notices, newest first, with no exact-phrase order.";
  if (first.more) return { ...first, searchNote: `${searchNote} This page did not reach them.` };

  // How many other notices match, to know how many personnel listings earlier pages gave. Only a
  // page that starts past the last of them has to ask.
  let others = offset + first.notices.length;
  if (offset > 0 && first.notices.length === 0) {
    // Two steps, so the long searched-text expression is sent once: sent once per word test, it made
    // a 27,000-character URL for "Li Wu", which NYC Open Data refused (HTTP 414).
    const $query = `SELECT ${computed(NOTICE_FIELDS)}, section_name WHERE ${NOT_PERSONNEL} AND ${wordTests(words, true)} |> SELECT count(1) as n`;
    const [row] = await sodaFetch({ $query }, SEARCH_TIMEOUT_MS, deadline);
    others = Number(row?.n ?? 0);
  }
  const room = limit - first.notices.length;
  try {
    // With no room left, this only learns whether a personnel listing follows.
    const staff = await search("section_name='Changes in Personnel'", PERSONNEL_FIELDS, false, "start_date DESC", room, Math.max(0, offset - others));
    return { notices: [...first.notices, ...staff.notices], offset, more: staff.more, searchNote };
  } catch (err) {
    // The other notices are still an answer. Asking again at the next offset tries the listings again.
    if (first.notices.length === 0 || !(err instanceof UpstreamError)) throw err;
    return { ...first, more: true, searchNote: `${searchNote} The Changes in Personnel listings could not be searched this time, so more may match.` };
  }
}

export function getNoticesByAgency(agencyName: string, limit = 25, offset = 0): Promise<NoticePage> {
  // SoQL `like` uses a literal `%` wildcard (https://dev.socrata.com/docs/functions/like.html).
  // A `%` or `_` typed in the agency name also acts as a wildcard: the Socrata docs this repo
  // cites give no escape for them, so they are passed through (README says so).
  // Build the SoQL value unencoded; URLSearchParams performs the single
  // URL-encoding pass. Single quotes are escaped by doubling per SQL rules.
  const escaped = soqlString(agencyName);
  return page({ where: `upper(agency_name) like upper('%${escaped}%')`, order: "start_date DESC" }, limit, offset);
}

export function getNoticesByType(noticeType: string, limit = 25, offset = 0): Promise<NoticePage> {
  return page({ where: `type_of_notice_description='${soqlString(noticeType)}'`, order: "start_date DESC" }, limit, offset);
}

export function getProcurementNotices(limit = 25, offset = 0): Promise<NoticePage> {
  // Values live-verified against the dataset 2026-07-06 (see NOTICE_TYPES).
  return page(
    {
      where: "type_of_notice_description in ('Solicitation','Award','Intent to Award','Intent to Negotiate','Vendor List')",
      order: "start_date DESC",
    },
    limit,
    offset
  );
}

/**
 * get_public_hearings' $where. The three hearing types are taken whole. The generic "Notice"
 * type is not: checked live 2026-12-23 (notices since 2025-12-01), it was 2,640 rows, of which
 * 1,625 are in the section "Public Comment on Contract Awards" (real comment periods) and the
 * rest are mostly Special Materials: Local Law 63 contract notices (348), Comptroller advance
 * payment notices, executive orders, proclamations, minor rules violation ratifications. A
 * Notice is kept when it is in that section, or its title or first description says hearing,
 * comment or meeting: that keeps concept papers, environmental review notices, School
 * Construction Authority filings and reopened rule comment periods, which invite comment in
 * their text but not in their title. It drops 926 of the 2,640. Minor rules violation
 * ratifications are left out by their text: they cite the "notice and comment requirements" an
 * agency missed, and invite no comment (bench loop 2, same day). Values are in NOTICE_TYPES.
 */
export const PUBLIC_HEARINGS_WHERE =
  "type_of_notice_description in ('Public Hearings','Public Comment','Meeting') OR " +
  "(type_of_notice_description = 'Notice' AND (section_name = 'Public Comment on Contract Awards' OR " +
  "upper(short_title) like '%HEARING%' OR upper(short_title) like '%COMMENT%' OR upper(short_title) like '%MEETING%' OR " +
  "((upper(additional_description_1) like '%PUBLIC HEARING%' OR upper(additional_description_1) like '%PUBLIC MEETING%' OR " +
  "upper(additional_description_1) like '%COMMENT%') AND upper(additional_description_1) not like '%MINOR RULE%')))";

export function getPublicHearings(limit = 25, offset = 0): Promise<NoticePage> {
  return page({ where: PUBLIC_HEARINGS_WHERE, order: "start_date DESC" }, limit, offset);
}

/** The open list's $where: a due date and time still ahead in New York, or a due date of today
 * at 00:00, which in this dataset means no closing time was entered (Fix A): such a notice
 * stays listed through the end of its due date. Only `>` and `=` on due_date, as before. */
export function openSolicitationsWhere(now: Date): string {
  return `type_of_notice_description='Solicitation' AND (due_date > '${nyNow(now)}' OR due_date = '${nyToday(now)}T00:00:00.000')`;
}

/** How far back the extra query looks for amended and cancelled notices, and how many it takes. */
export const AMENDMENT_LOOKBACK_DAYS = 400;
export const AMENDMENT_LIMIT = 1000;
/** Only the fields matching needs (src/solicitations.ts). */
const AMENDMENT_FIELDS = "request_id,start_date,due_date,pin,agency_name,short_title";

/** The extra query's $where: solicitations posted in the last 400 days whose title starts with one
 * of the three amendment prefixes seen in the data (src/solicitations.ts), in the code's existing
 * `like 'text%'` form. */
export function amendmentsWhere(now: Date): string {
  const since = nyToday(new Date(now.getTime() - AMENDMENT_LOOKBACK_DAYS * 86_400_000));
  return (
    `type_of_notice_description='Solicitation' AND start_date >= '${since}' AND ` +
    `(short_title like 'Bid Extension:%' OR short_title like 'Correction:%' OR short_title like 'Cancellation:%')`
  );
}

const AMENDMENT_TEXT_FIELDS = ["request_id", "start_date", "due_date", "agency_name", "short_title"] as const;

/** A row from the extra query that matching can use: a plain object whose matching fields are text
 * (pin may be missing; a short or missing PIN simply never matches). */
function isAmendmentRow(r: unknown): r is CityRecordNotice {
  if (r === null || typeof r !== "object" || Array.isArray(r)) return false;
  const o = r as Record<string, unknown>;
  return AMENDMENT_TEXT_FIELDS.every((k) => typeof o[k] === "string") && (o.pin === undefined || typeof o.pin === "string");
}

export interface OpenSolicitationsPage extends NoticePage {
  /** Amended and cancelled notices to match against, or null when they could not be checked. */
  amendments: CityRecordNotice[] | null;
  /** A plain sentence when the amendment check failed or was cut at AMENDMENT_LIMIT. */
  amendmentNote?: string;
}

export async function getOpenSolicitations(
  limit = 25,
  offset = 0,
  now: Date = new Date(clock.now())
): Promise<OpenSolicitationsPage> {
  // Compare with the date AND time in New York, in due_date's own floating form: a deadline
  // earlier today has passed (comparing with the bare date counted it as open all day), and
  // New York time, not UTC, so the evening and daylight saving come out right.
  const deadline = clock.now() + CALL_BUDGET_MS;
  const main = await page({ where: openSolicitationsWhere(now), order: "due_date ASC" }, limit, offset, deadline);
  if (main.notices.length === 0) return { ...main, amendments: [] };
  // One extra request, after the main one and inside the same budget: amended and cancelled
  // notices, which may sit on another page or be past their due date. Its failure never fails
  // the answer.
  try {
    const rows = await sodaFetch(
      {
        $select: AMENDMENT_FIELDS,
        $where: amendmentsWhere(now),
        $order: "start_date DESC,:id",
        $limit: String(AMENDMENT_LIMIT + 1),
      },
      REQUEST_TIMEOUT_MS,
      deadline
    );
    const cut = rows.length > AMENDMENT_LIMIT;
    // Keep only rows that look like notices: an object whose matching fields are text. Anything
    // else ([null], numbers, a pin that is a number) is skipped and counted, never trusted.
    const usable = rows.slice(0, AMENDMENT_LIMIT).filter(isAmendmentRow);
    const skipped = Math.min(rows.length, AMENDMENT_LIMIT) - usable.length;
    const notes = [
      cut ? `More than ${AMENDMENT_LIMIT} amended or cancelled solicitations were posted in the last ${AMENDMENT_LOOKBACK_DAYS} days; only the newest ${AMENDMENT_LIMIT} were checked against this list.` : "",
      skipped ? `The amended-notice check returned ${skipped} entr${skipped === 1 ? "y" : "ies"} that did not look like a notice; ${skipped === 1 ? "it was" : "they were"} skipped.` : "",
    ].filter(Boolean);
    return { ...main, amendments: usable, ...(notes.length ? { amendmentNote: notes.join(" ") } : {}) };
  } catch (err) {
    const why = errorSummary(err, 200).replace(/\.$/, "");
    return {
      ...main,
      amendments: null,
      amendmentNote: `Amended, extended and cancelled notices could not be checked this time (${why}). Notices on other pages or past their due date were not checked, so a notice here may have a newer deadline or a cancellation notice.`,
    };
  }
}

export function getNoticesByDateRange(startDate: string, endDate: string, limit = 50, offset = 0): Promise<NoticePage> {
  // Live-verified 2026-07-06: every start_date in the dataset carries a
  // midnight time component (query with date_extract_hh/mm != 0 returned 0
  // rows), so `<= endDate` safely includes the full end day. Revisit if the
  // dataset ever starts publishing non-midnight start_date values.
  return page(
    {
      where: `start_date >= '${soqlString(startDate)}' AND start_date <= '${soqlString(endDate)}'`,
      order: "start_date DESC",
    },
    limit,
    offset
  );
}
