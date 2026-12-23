// Bench loop 1 (2026-12-23): three answers that looked like real results but were not.
// Offline: fetch is mocked.
import test from "node:test";
import assert from "node:assert/strict";
import { callTool, TOOLS } from "../dist/tools.js";
import { getPublicHearings, PUBLIC_HEARINGS_WHERE } from "../dist/city-record.js";

function mockRows(t, rows = []) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(new URL(String(url)).searchParams);
    return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}
const body = (r) => JSON.parse(r.content[0].text);

test("an empty or blank agency_name or query is refused before any request", async (t) => {
  const calls = mockRows(t, [{ request_id: "1", agency_name: "Homeless Services" }]);
  for (const [name, args, field] of [
    ["get_notices_by_agency", { agency_name: "" }, "agency_name"],
    ["get_notices_by_agency", { agency_name: "   " }, "agency_name"],
    ["search_notices", { query: "" }, "query"],
    ["search_notices", { query: " \t" }, "query"],
  ]) {
    const r = await callTool(name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(r.content[0].text, new RegExp(`${field}: must not be empty`));
  }
  assert.equal(calls.length, 0);
});

test("an agency name that matches no agency says so and says how to find the right name", async (t) => {
  mockRows(t, []);
  const b = body(await callTool("get_notices_by_agency", { agency_name: "DCAS" }));
  assert.equal(b.showing, 0);
  assert.match(b.no_match, /No agency name in City Record Online contains "DCAS"/);
  assert.match(b.no_match, /not that the agency published nothing/);
  assert.match(b.no_match, /Citywide Administrative Services/);
  assert.match(b.no_match, /search_notices/);
});

test("past the last page, an empty agency answer does not claim the name is unknown", async (t) => {
  mockRows(t, []);
  const b = body(await callTool("get_notices_by_agency", { agency_name: "Parks", offset: 500 }));
  assert.equal(b.no_match, undefined);
});

test("a matching agency answers exactly as before, with no no_match field", async (t) => {
  mockRows(t, [{ request_id: "1", agency_name: "Parks and Recreation" }]);
  const b = body(await callTool("get_notices_by_agency", { agency_name: "Parks" }));
  assert.equal(b.showing, 1);
  assert.equal(b.no_match, undefined);
});

test("get_notices_by_agency no longer gives an acronym as its example", () => {
  const t = TOOLS.find((x) => x.name === "get_notices_by_agency");
  const d = t.inputSchema.properties.agency_name.description;
  assert.doesNotMatch(d, /e\.g\. 'DCAS'/);
  assert.match(d, /e\.g\. 'Citywide Administrative Services'/);
  assert.match(d, /acronyms \(DCAS\) do not match/);
});

test("get_public_hearings keeps hearing, comment and meeting types, and only hearing-like generic Notices", async (t) => {
  const calls = mockRows(t, []);
  await getPublicHearings();
  const where = calls[0].get("$where");
  assert.equal(where, PUBLIC_HEARINGS_WHERE);
  assert.match(where, /^type_of_notice_description in \('Public Hearings','Public Comment','Meeting'\) OR \(type_of_notice_description = 'Notice' AND \(/);
  assert.match(where, /section_name = 'Public Comment on Contract Awards'/);
  for (const w of ["HEARING", "COMMENT", "MEETING"]) assert.match(where, new RegExp(`upper\\(short_title\\) like '%${w}%'`));
  for (const w of ["PUBLIC HEARING", "PUBLIC MEETING", "COMMENT"]) assert.match(where, new RegExp(`upper\\(additional_description_1\\) like '%${w}%'`));
  // A ratification cites the comment rules an agency missed; it invites no comment (loop 2).
  assert.match(where, /COMMENT%'\) AND upper\(additional_description_1\) not like '%MINOR RULE%'\)/);
  // The generic type is no longer taken whole.
  assert.doesNotMatch(where, /'Meeting','Notice'\)/);
});
