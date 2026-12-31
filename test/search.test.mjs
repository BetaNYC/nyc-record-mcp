// search_notices with several words (#43): one `like` query for every word, exact phrase first, then
// Changes in Personnel listings. Offline: fetch is mocked and answers by which section is asked for.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { callTool } from "../dist/tools.js";
import { searchNotices, searchWords } from "../dist/city-record.js";

const rows = (prefix, n) => Array.from({ length: n }, (_, i) => ({ request_id: `${prefix}${i}`, our_text: "OURS" }));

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
  assert.equal(order, "case(our_text like '%MAYOR''S OFFICE HEARINGS%',1,true,0) DESC,start_date DESC,:id");
  assert.ok(page.notices.every((n) => !("our_text" in n)), "our computed column is not passed off as the City's");
});

test("words lose quotes and outer punctuation, repeats count once, and a short word must start a word", async (t) => {
  assert.deepEqual(searchWords(' "Open Data," (open) - R&D '), ["OPEN", "DATA", "R&D"]);
  assert.deepEqual(searchWords('"100%," % construction'), ["100%", "CONSTRUCTION"]);
  const calls = mock(t, { others: 5, staff: 0 }); // it checks the URL length: 15,004 was answered, 18,004 refused (live, 2026-12-30)
  await searchNotices("art grants", 2);
  assert.match(calls[0].get("$where"), /like '% ART%' OR .*like '%\(ART%'/s);
  assert.match(calls[0].get("$where"), /like '%ART%' AND .*like '%GRANT%' AND \(.*like '% ART%'/s, "the plain test only narrows; the word-start test still applies");
  assert.ok(["\tART", "\rART", "\u00a0ART", "\u001aART", '"ART', "''ART"].every((w) => calls[0].get("$where").includes(`like '%${w}%'`)), "after the City's odd spaces and broken quotes too");
  const page = await searchNotices("Men's shelter", 2);
  assert.match(calls[1].get("$where"), /like '%MEN%' AND .*like '%SHELTER%' AND \(.*like '% MEN%'/s, "Men's is a short word too, or it would match department");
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

test("a short word is found after every character that comes before one in the recorded notices, but not in an HTML tag", async (t) => {
  const recorded = new Set();
  const dir = new URL("../eval/fixtures/", import.meta.url);
  for (const file of readdirSync(dir)) {
    // JSON text inside JSON text: read every string of it, however deep.
    const read = (v) => {
      if (typeof v === "string") {
        if (/^\s*[[{]/.test(v)) try { return read(JSON.parse(v)); } catch {}
        for (const [, before] of v.matchAll(/([^\p{L}\p{M}\p{N}])[\p{L}\p{N}]{1,3}(?![\p{L}\p{N}])/gu)) recorded.add(before);
      } else if (v && typeof v === "object") Object.values(v).forEach(read);
    };
    const { key: _request, ...answer } = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    read(answer);
  }
  assert.ok(recorded.size > 20, `${recorded.size} characters read`);
  const calls = mock(t, { others: 5, staff: 0 });
  await searchNotices("Room #143", 2);
  const where = calls[0].get("$where");
  const missed = [...recorded].filter((c) => !where.includes(`like '%${c === "'" ? "''" : c === "_" ? "\\_" : c}143%'`));
  assert.deepEqual(missed.sort(), ["<", "=", "\u00b0"], "left out: HTML tags, web addresses, degrees");
});

// Every distinct notice in the recorded answers.
const recorded = new Map();
{
  const dir = new URL("../eval/fixtures/", import.meta.url);
  const read = (v) => {
    if (typeof v === "string" && /^\s*[[{]/.test(v)) try { return read(JSON.parse(v)); } catch {}
    if (v && typeof v === "object") { if (v.request_id) recorded.set(v.request_id, v); Object.values(v).forEach(read); }
  };
  for (const file of readdirSync(dir)) read(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
}

/** NYC Open Data's part, done here on given notices: the request's own replace() and like, for the notices query. */
function cityAnswers(t, notices) {
  const unquote = (x) => x.replaceAll("''", "'");
  t.mock.method(globalThis, "fetch", async (url) => {
    const p = new URL(String(url)).searchParams;
    assert.ok(!/<\/?[a-z]/i.test(String(url) + p), "NYC Open Data refuses whole tags (HTTP 403)");
    if (p.get("$where").startsWith("section_name='Changes in Personnel'")) return Response.json([]);
    const fields = [...p.get("$select").matchAll(/coalesce\((\w+),/g)].map((m) => m[1]);
    const changes = [...p.get("$select").matchAll(/,'((?:[^']|'')+)','([^']*)'\)/g)].map((m) => [unquote(m[1]), m[2]]);
    const found = notices.filter((n) => {
      const text = changes.reduce((s, [from, to]) => s.replaceAll(from, to), (" " + fields.map((f) => n[f] ?? "").join(" ")).toUpperCase());
      return p.get("$where").split(" AND ").slice(1).every((group) =>
        [...group.matchAll(/like '%((?:[^']|'')*)%'/g)].some((m) => text.includes(unquote(m[1]).replace(/\\(.)/g, "$1"))));
    });
    return Response.json(found);
  });
}

test("HTML in a notice does not hide its words or count as words", async (t) => {
  cityAnswers(t, [...recorded.values()].filter((n) => n.section_name !== "Changes in Personnel"));
  for (const [query, id] of [["501 West 174th Street", "20261211020"], ["201A East 124th Street", "20261211015"], ["1310 46th Street", "20261211004"], ["Training Room #143", "20260819019"], ["HHC Woodhull", "20100201006"]]) {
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
  ];
  cityAnswers(t, rows);
  const black = await searchNotices("Black owned");
  assert.deepEqual(black.notices.map((n) => n.request_id), ["RARE", "REAL"], "nothing is dropped");
  assert.match(black.searchNote, /^These seem to match only .* about the search: RARE\. Every notice/);
  for (const [query, id] of [["AT&T renewal", "ATT"], ["R&D technology", "RD"], ["bids@example.com construction", "MAIL"], ["Neil Armstrong", "NEIL"]]) {
    const { notices, searchNote } = await searchNotices(query);
    assert.deepEqual(notices.map((n) => n.request_id), [id], query);
    assert.match(searchNote, /^Every notice/, query);
  }
});
