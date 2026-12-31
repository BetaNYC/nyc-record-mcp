// search_notices with several words (#43): one `like` query for every word, exact phrase first, then
// Changes in Personnel listings. Offline: fetch is mocked and answers by which section is asked for.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { callTool } from "../dist/tools.js";
import { searchNotices, searchWords } from "../dist/city-record.js";

const rows = (prefix, n) => Array.from({ length: n }, (_, i) => ({ request_id: `${prefix}${i}`, our_text: "OURS", our_words: "OURS" }));

/** `others` notices and `staff` personnel listings match; `staff: null` makes that request fail. */
function mock(t, { others, staff }) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const p = new URL(String(url)).searchParams;
    calls.push(p);
    assert.ok(String(url).length < 15000, `URL of ${String(url).length} characters`);
    const isStaff = p.get("$where")?.startsWith("section_name='Changes in Personnel'");
    if (isStaff && staff === null) throw new DOMException("slow", "TimeoutError");
    if (p.get("$query")?.endsWith("SELECT count(1) as n")) return Response.json([{ n: String(others) }]);
    const all = isStaff ? rows("S", staff) : rows("N", others);
    const off = Number(p.get("$offset"));
    return Response.json(all.slice(off, off + Number(p.get("$limit"))));
  });
  return calls;
}
const ids = (page) => page.notices.map((n) => n.request_id);

test("one word goes to full-text search, as before; several words do not", async (t) => {
  const calls = mock(t, { others: 50, staff: 0 });
  await searchNotices("parks");
  assert.equal(calls[0].get("$q"), "parks");
  assert.equal(calls[0].get("$select"), null);
  const page = await searchNotices('Mayor\'s "Office"  hearings', 2);
  assert.equal(calls.length, 2, "a page filled by other notices asks nothing about personnel listings");
  const [where, order] = [calls[1].get("$where"), calls[1].get("$order")];
  assert.equal(calls[1].get("$q"), null);
  assert.ok(where.endsWith("AND our_text like '%MAYOR%' AND our_text like '%OFFICE%' AND our_text like '%HEARING%'"), where);
  assert.match(order, /^case\(our_text like '%MAYOR-S OFFICE HEARINGS%',1,our_text not like '%~SPAN%',0,replace\(.* like '%MAYOR-S OFFICE HEARINGS%',1,true,0\) DESC,start_date DESC,:id$/);
  assert.ok(page.notices.every((n) => !("our_text" in n || "our_words" in n)), "our computed columns are not passed off as the City's");
});

test("words lose quotes and outer punctuation, repeats count once, and a short word must start a word", async (t) => {
  assert.deepEqual(searchWords(' "Open Data," (open) - R&D '), ["OPEN", "DATA", "R&D"]);
  assert.deepEqual(searchWords('"100%," % construction'), ["100%", "CONSTRUCTION"]);
  const calls = mock(t, { others: 5, staff: 0 }); // it checks the URL length: 15,004 was answered, 18,004 refused (live, 2026-12-30)
  await searchNotices("art grants", 2);
  assert.match(calls[0].get("$where"), /our_text like '%ART%' AND our_text like '%GRANT%' AND our_words like '% ART%'$/, "the plain test only narrows; the word-start test still applies");
  assert.ok(["(", "-", '"'].every((c) => calls[0].get("$select").includes(`,'${c}',' ')`)), "our_words has a space for what can stand before a word");
  const page = await searchNotices("Men's shelter", 2);
  assert.match(calls[1].get("$where"), /like '%MEN%' AND .*like '%SHELTER%' AND our_words like '% MEN%'$/, "Men's is a short word too, or it would match department");
  assert.match(page.searchNote, /did not reach them/);
  await searchNotices("NYC RFP for a new bus at PS 11", 2);
});

test("paging runs through the other notices, then the personnel listings, with none missed or repeated", async (t) => {
  for (const [others, staff] of [[5, 4], [6, 4], [0, 7], [4, 0], [1, 1]]) {
    mock(t, { others, staff });
    const seen = [];
    for (let offset = 0, more = true; more; offset += 3) {
      const page = await searchNotices("Li Wu", 3, offset); // short words make the longest queries
      seen.push(...ids(page));
      more = page.more;
      assert.ok(seen.length <= others + staff);
    }
    assert.deepEqual(seen, [...rows("N", others), ...rows("S", staff)].map((r) => r.request_id), `${others} + ${staff}`);
    t.mock.restoreAll();
  }
});

test("if the personnel listings cannot be searched, the other notices still come back and the answer says so", async (t) => {
  mock(t, { others: 2, staff: null });
  const body = JSON.parse((await callTool("search_notices", { query: "open data", limit: 5 })).content[0].text);
  assert.equal(body.showing, 2);
  assert.equal(body.more_available, true);
  assert.match(body.how_to_get_more, /offset 2 /);
  assert.match(body.search_note, /exact phrase come first.*Personnel listings could not be searched this time/);
  t.mock.restoreAll();
  mock(t, { others: 0, staff: null });
  assert.equal((await callTool("search_notices", { query: "open data" })).isError, true, "nothing found and not all searched is a failure, not an empty answer");
});

test("% and _ in a search mean themselves, and a name in personnel listings is not cut like a plural", async (t) => {
  const calls = mock(t, { others: 0, staff: 1 });
  await searchNotices("OP_N 100% James", 3);
  const [others, staff] = calls.map((c) => c.get("$where"));
  assert.ok(others.includes("like '%OP\\_N%'"), others);
  assert.ok(calls[0].get("$order").includes("like '%OP\\_N 100\\% JAMES%'"));
  assert.ok([others, staff].every((w) => w.includes("like '%100\\%%'")), "100% is not any 100");
  assert.ok(others.includes("like '%JAME%'"));
  assert.ok(staff.includes("like '%JAMES%'") && !staff.includes("like '%JAME%'"));
});

// Every distinct notice in the recorded answers.
const recorded = new Map();
{
  const dir = new URL("../eval/fixtures/", import.meta.url);
  const read = (v) => {
    if (typeof v === "string" && /^\s*[[{]/.test(v)) try { return read(JSON.parse(v)); } catch {}
    if (v && typeof v === "object") { if (v.request_id && Object.keys(v).length > Object.keys(recorded.get(v.request_id) ?? {}).length) recorded.set(v.request_id, v); Object.values(v).forEach(read); }
  };
  for (const file of readdirSync(dir)) read(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
}

/** NYC Open Data's part, done here on given notices, for the notices query: the request's own replace(),
 * like, phrase order (newest first after it), limit and offset. */
function cityAnswers(t, notices) {
  const unquote = (x) => x.replaceAll("''", "'");
  const matches = (text, test) => [...test.matchAll(/like '%((?:[^']|'')*)%'/g)].some((m) => text.includes(unquote(m[1]).replace(/\\(.)/g, "$1")));
  t.mock.method(globalThis, "fetch", async (url) => {
    const p = new URL(String(url)).searchParams;
    assert.ok(!/<\/?[a-z]/i.test([...p.values()].join(" ")), "NYC Open Data refuses whole tags (HTTP 403)");
    if (p.get("$where").startsWith("section_name='Changes in Personnel'")) return Response.json([]);
    const fields = [...p.get("$select").matchAll(/coalesce\((\w+),/g)].map((m) => m[1]);
    const between = p.get("$select").match(/\|\| '([^']*)' \|\| coalesce/)[1];
    const changed = (text, expression) => [...expression.matchAll(/,'((?:[^']|'')+)','([^']*)'\)/g)].reduce((s, m) => s.replaceAll(unquote(m[1]), m[2]), text);
    const [toText, toWords] = p.get("$select").split(" as our_text,");
    const hasPhrase = (text, order) => {
      const [asIs, hasTag, cleaned] = order.split(/,[01],/);
      return matches(text, asIs) || (matches(text, hasTag) && matches(changed(text, cleaned), cleaned));
    };
    const found = notices
      .map((n) => [n, changed((" " + fields.map((f) => n[f] ?? "").join(between)).toUpperCase(), toText)])
      .filter(([, text]) => p.get("$where").split(" AND ").slice(1).every((group) => matches(group.startsWith("our_words") ? changed(text, toWords) : text, group)))
      .map(([n, text]) => [n, hasPhrase(text, p.get("$order")) ? 1 : 0])
      .sort(([a, x], [b, y]) => y - x || String(b.start_date ?? "").localeCompare(String(a.start_date ?? "")))
      .map(([n]) => n);
    return Response.json(found.slice(+p.get("$offset"), +p.get("$offset") + +p.get("$limit")));
  });
}

test("HTML in a notice does not hide its words or count as words", async (t) => {
  cityAnswers(t, [...recorded.values()].filter((n) => n.section_name !== "Changes in Personnel"));
  for (const [query, id] of [["501 West 174th Street", "20261211020"], ["201A East 124th Street", "20261211015"], ["1310 46th Street", "20261211004"], ["Training Room #143", "20260819019"], ["HHC Woodhull", "20100201006"], ["HPD 1-646-992-2010", "20261211020"]]) {
    const { notices, searchNote } = await searchNotices(query, 500);
    assert.ok(notices.some((n) => n.request_id === id), `${query} finds ${id}`);
    assert.ok(!searchNote.split("Every notice")[0].includes(id), `${id} is a real match for ${query}`);
  }
  for (const [query, id] of [["Black owned", "20261214002"], ["family planning", "20260819019"], ["spa meeting", "20260819019"]]) {
    const { notices } = await searchNotices(query, 500);
    assert.ok(!notices.some((n) => n.request_id === id), `${query} does not find ${id}`);
  }
});

test("a notice that seems to match only through rarer HTML is still listed, and named; plain text is not taken for HTML", async (t) => {
  const rows = [
    { request_id: "RARE", short_title: "Owned", additional_description_1: "<p style='border:thin dashed black'>x</p>" },
    { request_id: "REAL", short_title: "Black-owned" },
    { request_id: "ATT", short_title: "Telecom contract with AT&T; renewal" },
    { request_id: "RD", short_title: "R&D; Technology projects" },
    { request_id: "MAIL", short_title: "Request for construction", contact_name: "Procurement <bids@example.com>" },
    { request_id: "NEIL", short_title: "Award", contact_name: "<Neil Armstrong>" },
    { request_id: "URL", short_title: "Solar", additional_description_1: "Download forms at <https://nyc.gov/bids> today." },
    { request_id: "LESS", short_title: "Transit", additional_description_1: "<p>If x<y, vendor shall deliver electric buses.</p>" },
  ];
  cityAnswers(t, rows);
  const black = await searchNotices("Black owned");
  assert.deepEqual(black.notices.map((n) => n.request_id), ["RARE", "REAL"], "nothing is dropped");
  assert.match(black.searchNote, /^These seem to match only .* about the search: RARE\. Every notice/);
  for (const [query, id] of [["AT&T renewal", "ATT"], ["R&D technology", "RD"], ["bids@example.com construction", "MAIL"], ["Neil Armstrong", "NEIL"], ["nyc bids", "URL"], ["electric buses", "LESS"]]) {
    const { notices, searchNote } = await searchNotices(query);
    assert.deepEqual(notices.map((n) => n.request_id), [id], query);
    assert.match(searchNote, /^Every notice/, query);
  }
});

test("a short word is found after every character that comes before one in the recorded notices, but not in an HTML tag", async (t) => {
  const before = new Set();
  for (const { our_text: _ours, our_words: _too, ...notice } of recorded.values()) {
    for (const [, c] of Object.values(notice).join(" ").matchAll(/([^\p{L}\p{M}\p{N}])[\p{L}\p{N}]{1,3}(?![\p{L}\p{N}])/gu)) before.add(c);
  }
  assert.ok(before.size > 20, `${before.size} characters read`);
  cityAnswers(t, [...before].map((c) => ({ request_id: c, short_title: `Room x${c}143` })));
  const { notices } = await searchNotices("Room 143", 100);
  assert.deepEqual([...before].filter((c) => !notices.some((n) => n.request_id === c)).sort(), ["<", "=", "\u00b0"], "left out: HTML tags, web addresses, degrees");
});

test("a phrase comes first however its spaces are written, and does not run from one column into the next", async (t) => {
  cityAnswers(t, [...recorded.values()].filter((n) => n.section_name !== "Changes in Personnel"));
  const text = (n) => Object.entries(n).filter(([k]) => !k.startsWith("our_")).map(([, v]) => v).join(" ~ ").replace(/<[^>]*>|\s/g, " ").replace(/ +/g, " ");
  for (const [query, id] of [["October 15", "20260930001"], ["October\u00a015", "20260930001"], ["Building systems", "20250522052"], ["Project No", "20040415016"]]) {
    const ids = (await searchNotices(query, 500)).notices.map((n) => n.request_id);
    const real = ids.filter((i) => new RegExp(query.replace(/\s/g, " "), "i").test(text(recorded.get(i))));
    assert.ok(real.includes(id), query);
    assert.deepEqual(ids.slice(0, real.length).sort(), real.sort(), `${query}: the notices with the phrase, and only they, come first`);
  }
});

test("a phrase comes first when formatting code runs through it, or quotation marks or punctuation stand around it", async (t) => {
  cityAnswers(t, [...recorded.values()].filter((n) => n.section_name !== "Changes in Personnel"));
  const first = async (query, n) => (await searchNotices(query, 500)).notices.slice(0, n).map((x) => x.request_id);
  assert.deepEqual(await first("proposed 7 contracts", 1), ["20261211004"]);
  assert.deepEqual(await first("vendor to provide", 1), ["20261110016"], "a <span> with no style too");
  assert.match((await searchNotices("all hearings", 500)).searchNote.split("Every notice")[0], /20261211020/, "C<span>all is Call, not all");
  assert.deepEqual((await first("Procurement Method: Discretionary", 3)).sort(), ["20261209002", "20261211003", "20261211015"]);
  const plain = await first("mental health");
  for (const query of ["'mental health'", "\u2018mental health\u2019", '"mental health"', "(mental health)?"]) assert.deepEqual(await first(query), plain, query);
});

test("a search of only a broken character goes to full-text search, not out as a broken request", async (t) => {
  const calls = mock(t, { others: 0, staff: 0 });
  await searchNotices("\ufffd");
  assert.equal(calls[0].get("$q"), "\ufffd");
});

test("a name with the City's broken character is found as an answer shows it, and as people write it", async (t) => {
  const calls = mock(t, { others: 0, staff: 0 });
  await searchNotices("O\u2019Brien Pat", 2);
  assert.match(calls[1].get("$select"), /'\u001a','-'\),'{4},'-'\) as our_text,/, "personnel listings too");
  assert.match(calls[1].get("$where"), /like '%O-BRIEN%'/);
  t.mock.restoreAll();
  cityAnswers(t, [...recorded.values()].filter((n) => n.section_name !== "Changes in Personnel"));
  for (const [query, id] of [["D\ufffdEmic Playground", "20261109005"], ["117\ufffd180", "20250530031"], ["D'Emic Playground", "20261109005"], ["D\u2019Emic Playground", "20261109005"], ["Public Law 117\ufffd180", "20250530031"], ["Public Law 117-180", "20250530031"]]) {
    const { notices, searchNote } = await searchNotices(query, 100);
    assert.ok(notices.some((n) => n.request_id === id), query);
    assert.ok(!searchNote.split("Every notice")[0].includes(id), query);
  }
});
