// search_notices with several words (#43): one `like` query for every word, exact phrase first, then
// Changes in Personnel listings. Offline: fetch is mocked and answers by which section is asked for.
import test from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../dist/tools.js";
import { searchNotices, searchWords } from "../dist/city-record.js";

const rows = (prefix, n) => Array.from({ length: n }, (_, i) => ({ request_id: `${prefix}${i}`, betanyc_search_text: "OURS" }));

/** `others` notices and `staff` personnel listings match; `staff: null` makes that request fail. */
function mock(t, { others, staff }) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const p = new URL(String(url)).searchParams;
    calls.push(p);
    const isStaff = p.get("$where")?.startsWith("section_name='Changes in Personnel'");
    if (isStaff && staff === null) throw new DOMException("slow", "TimeoutError");
    if (p.get("$select")?.startsWith("count(1)")) return Response.json([{ n: String(others) }]);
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
  assert.ok(where.endsWith("AND betanyc_search_text like '%MAYOR%' AND betanyc_search_text like '%OFFICE%' AND betanyc_search_text like '%HEARING%'"), where);
  assert.equal(order, "case(betanyc_search_text like '%MAYOR''S OFFICE HEARINGS%',1,true,0) DESC,start_date DESC,:id");
  assert.ok(page.notices.every((n) => !("betanyc_search_text" in n)), "our computed column is not passed off as the City's");
});

test("words lose quotes and outer punctuation, repeats count once, and a short word must start a word", async (t) => {
  assert.deepEqual(searchWords(' "Open Data," (open) - R&D '), ["OPEN", "DATA", "R&D"]);
  const calls = mock(t, { others: 5, staff: 0 });
  await searchNotices("art grants", 2);
  assert.match(calls[0].get("$where"), /like '% ART%' OR .*like '%\(ART%'/);
  assert.doesNotMatch(calls[0].get("$where"), /like '%ART%'/);
});

test("paging runs through the other notices, then the personnel listings, with none missed or repeated", async (t) => {
  for (const [others, staff] of [[5, 4], [6, 4], [0, 7], [4, 0], [1, 1]]) {
    mock(t, { others, staff });
    const seen = [];
    for (let offset = 0, more = true; more; offset += 3) {
      const page = await searchNotices("open data", 3, offset);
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
