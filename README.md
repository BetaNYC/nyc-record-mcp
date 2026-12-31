# nyc-record-mcp

[![npm version](https://img.shields.io/npm/v/%40betanyc%2Fnyc-record-mcp)](https://www.npmjs.com/package/@betanyc/nyc-record-mcp)

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server for NYC City Record notices, powered by the [NYC Open Data](https://data.cityofnewyork.us/City-Government/City-Record-Online/dg92-zbpx) dataset.

The City Record is the official publication of the City of New York — procurement solicitations, contract awards, public hearings, and agency notices, all in one place.

Vibe coded with [Claude](https://claude.ai) by [BetaNYC](https://beta.nyc).

**[What's changed](WHATS-CHANGED.md)**: new tools, changes to what the tools return, and corrections, newest first.

**[Where the data comes from](DATA-SOURCES.json)**: the source, its publisher, how current it is, its terms, and where to report an error. Also published as a DCAT-US 3.0 catalog, [data.json](data.json).

---

## API key

**No API key is required.** The City Record dataset is public and this server works out of the box — no signup, no token.

Optionally, you can set a free [NYC Open Data (Socrata) app token](https://data.cityofnewyork.us/profile/app_tokens) to get higher rate limits under heavy use. It is not needed for normal use. To use one, set it as the `SOCRATA_APP_TOKEN` environment variable:

```bash
export SOCRATA_APP_TOKEN="your-app-token"
```

The server sends the token in the `X-App-Token` header, as [Socrata recommends](https://dev.socrata.com/docs/app-tokens.html), never in the URL, and never repeats it in an error message.

**How the server asks NYC Open Data.** One request per tool call (two for `get_open_solicitations`, and up to three for a `search_notices` of several words that reaches the personnel listings, one after the other), only when you ask; no background polling. Each request names the server in its User-Agent (`nyc-record-mcp/<version>`), gives up after 30 seconds (60 for `search_notices`, which NYC Open Data can take more than 30 seconds to answer), and is retried at most twice when NYC Open Data is busy (HTTP 429 or a server error), waiting as long as it asks (up to 10 seconds). One tool call spends at most 90 seconds in all, counting every try, wait and request: a try's timeout is cut to what is left, and no retry starts once the 90 seconds are spent. When something fails, the tool says what went wrong and what to try, plus at most 500 characters of what NYC Open Data said.

---

## What it does

Exposes 10 tools over MCP:

| Tool | Description |
|---|---|
| `search_notices` | Full-text search across all notices |
| `get_notices_by_agency` | Notices from a specific city agency |
| `get_notices_by_type` | Filter by notice type (Solicitation, Award, Public Hearings, etc.) |
| `get_procurement_notices` | Recent solicitations, awards, and intent-to-award notices |
| `get_public_hearings` | Public hearings, comment periods and meetings, and general notices that mention one, newest posted first |
| `get_open_solicitations` | Active RFPs/RFQs whose deadline (date and time, New York) has not passed |
| `get_notices_by_date_range` | All notices published within a date window |
| `whats_changed` | What changed in this server, newest first, from [WHATS-CHANGED.md](WHATS-CHANGED.md) (filter by date or tag) |
| `about_betanyc` | Who built this server, where to report a bug in this server or ask for a new feature, and BetaNYC's links |
| `about_data` | Where the data comes from, from [DATA-SOURCES.json](DATA-SOURCES.json): the publisher, whether it is an official record, how current it is, terms and credit line, where to check a notice and where to report an error |

---

## Tools reference

Every City Record tool answers with two text blocks. The first, `content[0].text`, is JSON and nothing else, so a program can `JSON.parse` it: `showing` (how many notices are in this answer), `offset`, `more_available` (whether more notices match after these), `how_to_get_more` (when more match: call again with the next `offset`), `note` (when your `limit` was lowered), the `notices`, and a `source` object. The last block is one line naming the source, its publisher, the time it was fetched from NYC Open Data, and a link to the whole dataset. Each notice also has its own link, `betanyc_link`, a field BetaNYC adds beside the City's fields: the notice's page on City Record Online, or, for a Changes in Personnel listing, which has no page there, its row on NYC Open Data. The last block reads:

```
Source: City Record Online (NYC Department of Citywide Administrative Services). Fetched from the source for this answer at 2026-11-18 13:24 EST (New York time). Link to the whole dataset: https://data.cityofnewyork.us/d/dg92-zbpx
```

> **Breaking change in 2.0.0 for programs that read the answers.** Up to 1.2.0, `content[0].text` was a bare JSON list of notices. From 2.0.0 it is a JSON object, and the notices are in its `notices` field. Change `JSON.parse(text)` to `JSON.parse(text).notices`. The Source line is a separate, last text block, so do not join the blocks before parsing. [CHANGELOG.md](CHANGELOG.md) has the old and new shapes, and the other breaking changes in 2.0.0 (the open-solicitation list, the stricter `limit`, `offset` and date checks, and the error text).

**Broken characters.** In the City's dataset, some dashes, curly quotes and other characters were lost, and a control character (U+001A) sits in their place. Every City Record tool shows each one as `�`. When an answer has any, `broken_characters` says how many, and the Source line says BetaNYC modified the data. They are marked, not taken out, because `07/01/2010` and `06/30/2011` would run together into one wrong number. A notice's page on City Record Online (`betanyc_link`) still has the original character; a Changes in Personnel listing has no such page.

`limit` is a whole number of at least 1; a larger number than the tool's maximum (100, or 200 for a date range) is lowered to the maximum, and the answer's `note` says so. `offset` is a whole number of at least 0. Anything else is refused with a plain message, and nothing is sent to NYC Open Data.

Every tool only reads, and says so to your AI app with MCP tool annotations (`readOnlyHint: true`). The seven City Record tools query NYC Open Data at the time you ask (`openWorldHint: true`); the three shared tools read files that ship with the package.

### `search_notices`

Search across notice titles, descriptions, agency names, vendors, contacts and the other text of a notice. An empty or blank `query` is refused.

One word goes to NYC Open Data's full-text search, newest first. With several words, every word must appear in a notice. Notices with the exact phrase come first, then the rest, each newest first. Changes in Personnel listings (City staff appointments, departures and pay changes) come after all other notices, newest first, with no exact-phrase order. The answer's `search_note` says so, and says when the page did not reach the personnel listings or they could not be searched. A word of 4 letters or more also matches inside a longer word; a shorter one must start a word. Outside personnel listings, a plural also finds its singular ("hearings" finds "hearing"). An apostrophe, a dash and the broken-character mark `�` count as the same, so in a search of several words "D'Emic Playground" and "D�Emic Playground" both find a notice whose apostrophe was lost. Some notices carry formatting code (HTML) in their text, such as `color:black`. The common code is left out of the search (the notices themselves are not changed); if a notice on the page still seems to match only through such code, `search_note` names it. Most searches take 1 to 10 seconds; one that has to read the personnel listings, such as a rare name, can take close to a minute, and now and then runs out of time and asks you to try again.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `query` | string | yes | — | A word, a phrase or several words |
| `limit` | integer | no | 25 | Max results (1 to 100; more is lowered to 100) |
| `offset` | integer | no | 0 | Skip this many notices, for the next page |

```
search_notices("affordable housing")
search_notices("cybersecurity", limit=50)
```

---

### `get_notices_by_agency`

Get notices from a specific city agency. Accepts partial name matches. A `%` or `_` in the name is passed to NYC Open Data's `like` match as typed, where it matches any text or any one character.

Agency names are written out in full, usually without "Department of" (DCAS is "Citywide Administrative Services"), and acronyms do not match. When the name matches no agency, the answer says so in a `no_match` field, with tips for finding the right name: an empty list there means the name was not found, not that the agency published nothing. An empty or blank `agency_name` is refused.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `agency_name` | string | yes | — | Part of the agency's full name, as the City Record writes it |
| `limit` | integer | no | 25 | Max results (1 to 100; more is lowered to 100) |
| `offset` | integer | no | 0 | Skip this many notices, for the next page |

```
get_notices_by_agency("Citywide Administrative Services")
get_notices_by_agency("City Planning")
get_notices_by_agency("Parks")
```

---

### `get_notices_by_type`

Filter notices by type.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `notice_type` | string | yes | — | One of: Solicitation, Award, Intent to Award, Intent to Negotiate, Public Hearings, Public Comment, Meeting, Notice, Vendor List, Sale |
| `limit` | integer | no | 25 | Max results (1 to 100; more is lowered to 100) |
| `offset` | integer | no | 0 | Skip this many notices, for the next page |

```
get_notices_by_type("Solicitation")
get_notices_by_type("Public Hearings")
get_notices_by_type("Award", limit=50)
```

---

### `get_procurement_notices`

Returns recent solicitations, awards, intent-to-award, and vendor list notices — the full procurement lifecycle.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | integer | no | 25 | Max results (1 to 100; more is lowered to 100) |
| `offset` | integer | no | 0 | Skip this many notices, for the next page |

```
get_procurement_notices()
get_procurement_notices(limit=100)
```

---

### `get_public_hearings`

Newest posted first, not in order of the event date, so this is not a list of upcoming hearings: read each notice's `event_date`.

Returns recent public hearings, public comment periods and agency meetings: every notice of type Public Hearings, Public Comment or Meeting, and those of the generic type Notice that are public comment on contract awards or whose title or description says hearing, comment or meeting. Other generic notices (Local Law 63 contract notices, advance payment notices, executive orders, proclamations and similar) are left out; `get_notices_by_type("Notice")` lists them all.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | integer | no | 25 | Max results (1 to 100; more is lowered to 100) |
| `offset` | integer | no | 0 | Skip this many notices, for the next page |

```
get_public_hearings()
```

---

### `get_open_solicitations`

Returns active solicitations whose due date and time, in New York, has not yet passed, sorted by soonest deadline first. A solicitation due at 10:00 today is gone from the list at 10:00.

**BetaNYC modified this list, so it is not the official record.** The official record is the [City Record Online dataset](https://data.cityofnewyork.us/d/dg92-zbpx). BetaNYC arranges the list. It folds an older extended or corrected notice under the newest notice for the same solicitation; the older one is then listed only by its request id and dates, in the newer one's `supersedes`, and its full row comes back with `include_superseded: true`. It lists matched cancellation notices apart, but a cancellation never takes a solicitation off the list. And it keeps 00:00 due dates through their day. Every row that is listed, in `notices` or in `cancelled`, keeps every City field unchanged, apart from the marks for broken characters above. `about_data` says this for this tool, from its own entry in [DATA-SOURCES.json](DATA-SOURCES.json) (`open-solicitations`). Each answer's Source line says it too, in the same words: "BetaNYC modified this data: left some records out and reshaped it. This copy should not be considered the official record. … Official record (link to the whole dataset): City Record Online …". The `source` object carries `changed_by_betanyc`. With `include_superseded: true` nothing is folded or moved, and the line says so. The other six City Record tools drop, fold and re-sort nothing. Each returns one page of the City's notices as NYC Open Data sends them, in the order the query asks for (newest first, except a search of several words), with BetaNYC's own fields beside them.

BetaNYC adds three things to this list. They are BetaNYC's reading of the City's titles and dates, not an official status, and they sit apart from the City's data: every listed row keeps all its City fields as published (apart from the marks for broken characters above), and BetaNYC's labels are under its `betanyc_notes` (and its link under `betanyc_link`).

- **No closing time given.** A due time of 00:00 means the City Record has no closing time for that notice (none was entered). Such a notice stays on the list through the end of its due date, with a note saying so. Check the notice or the agency for the real closing time.
- **Placeholder dates.** A due date more than a year away (2099-12-31, 2039 and so on) usually stands for an open-ended or long-term solicitation. The notice stays listed, its `due_date` unchanged, with a note saying the date looks like a placeholder.
- **Amended, extended and cancelled notices.** A change to a solicitation is posted as a new notice, with a title starting exactly "Bid Extension:", "Correction:" or "Cancellation:" (the only forms in the real data; "Bid Extension -" and other spellings are not read as amendments). Each notice's `betanyc_notes.notice_kind` says which (`original`, `extension`, `correction`, `cancellation`). When an extension, correction or repeat is clearly the same solicitation as an older notice, only the newest is listed, and its `supersedes` names the older ones (request id, posted date, due date). If the newest notice gives an earlier due date than the older ones, a note says so. **A cancellation never takes a solicitation off the list.** An agency can re-bid under the same PIN, agency and title and then cancel the old round, so a solicitation with a matching cancellation stays listed, with a note naming the cancellation notice (request id and posting date). A matched cancellation notice on the page is listed under `cancelled`, as the City's full row, with a note naming what it matches. To find amendments on other pages or past their due date, the tool makes one extra request (amended and cancelled solicitations posted in the last 400 days, at most 1,000). If that request fails, the list still comes back, with a note that amendments could not be checked.

Limits of this reading:

- Notices count as the same solicitation only on a strong match: the same PIN (at least 8 characters, because short PINs such as 3434 are reused for unrelated notices), the same agency, and the same title once the prefix is removed. Anything less is shown, not folded. So the list can still show the same solicitation twice, under slightly different titles.
- When the two newest notices for a solicitation were posted the same day, the tool cannot tell which came last, so both are listed with a note.
- A cancellation that matches no other notice stays in `notices`, with a note that it is a cancellation.
- `offset`, `limit` and `more_available` count notices as NYC Open Data returns them. The answer says how many were folded (`folded_into_newer_notice`) and how many are under `cancelled`, so `showing` can be smaller than `limit` even when more are available. `include_superseded: true` folds and moves nothing: every notice on the page is in `notices`, each labeled.
- `other_info_1` sometimes holds a date and time: that is the pre-bid meeting, not the deadline.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | integer | no | 25 | Max results (1 to 100; more is lowered to 100) |
| `offset` | integer | no | 0 | Skip this many notices, for the next page |
| `include_superseded` | boolean | no | false | List every notice, folded ones included, each labeled |

```
get_open_solicitations()
get_open_solicitations(limit=50)
```

---

### `get_notices_by_date_range`

Get all City Record notices published within a date range. Both dates must be real calendar dates (`2026-02-31` is refused), and the start must be on or before the end.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `start_date` | string | yes | — | Start date, YYYY-MM-DD |
| `end_date` | string | yes | — | End date, YYYY-MM-DD |
| `limit` | integer | no | 50 | Max results (1 to 200; more is lowered to 200) |
| `offset` | integer | no | 0 | Skip this many notices, for the next page |

```
get_notices_by_date_range("2026-05-01", "2026-05-19")
get_notices_by_date_range("2026-01-01", "2026-03-31", limit=200)
```

---

### `whats_changed`, `about_betanyc` and `about_data`

BetaNYC adds these three tools to each of its MCP servers, with the same inputs and output. `whats_changed` reads [WHATS-CHANGED.md](WHATS-CHANGED.md), which ships in the package, and never touches the network.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `since` | string | no | — | Changes on or after this date, YYYY-MM-DD |
| `tag` | string | no | — | Site, Data, MCP or Correction |
| `limit` | number | no | 10 | Max results (max 50) |

`about_betanyc` takes no parameters. It names the server and its version, who built it, where to report a bug in this server or ask for a new feature, and BetaNYC's links.

`about_data` answers from [DATA-SOURCES.json](DATA-SOURCES.json), which ships in the package, and never touches the network. Its one optional parameter, `topic`, takes the source's name (`city-record`) or a tool name. It says who publishes the data, whether it is an official record, how it reaches the server, how current it is, what it covers and leaves out, the terms of use and credit line, where to check a notice and where to report an error, and BetaNYC's address for questions about the data, lab@beta.nyc. The same facts are published as a DCAT-US 3.0 catalog, [data.json](data.json), generated from `DATA-SOURCES.json` with `python3 scripts/whats_changed.py about-data catalog DATA-SOURCES.json` (never edit it by hand).

```
whats_changed(tag="Correction")
about_betanyc()
about_data(topic="get_open_solicitations")
```

`src/betanyc-tools.ts`, `scripts/whats_changed.py`, `scripts/tests/catalog_validate.py` and `scripts/mcp_shared/` are copies of shared files in BetaNYC's workspace: never edit them here.

---

## Common workflows

### Track open RFPs before they close

```
get_open_solicitations()        → sorted by due date — soonest first
search_notices("technology")    → filter by topic to narrow scope
```

### Monitor a specific agency's procurement activity

```
get_notices_by_agency("Parks")           → all recent notices
get_notices_by_type("Solicitation")      → open bids from any agency
```

### Research recent contract awards

```
get_notices_by_type("Award")             → recent contract awards
search_notices("cybersecurity award")    → keyword-filtered awards
```

### Find public comment opportunities

```
get_public_hearings()                    → hearings, meetings, comment periods
get_notices_by_date_range("2026-05-01", "2026-05-31")   → by month
```

---

## Prerequisites

- Node.js 18 or later
- No API key required — the dataset is public
- Optional: [NYC Open Data app token](https://data.cityofnewyork.us/profile/app_tokens) for higher rate limits (set as `SOCRATA_APP_TOKEN`)

---

## Installation

From v1.1.1 the server is also published to the [official MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.BetaNYC/nyc-record-mcp`.

### Option 1 — npx (no install required)

```bash
npx @betanyc/nyc-record-mcp
```

### Option 2 — global install

```bash
npm install -g @betanyc/nyc-record-mcp
nyc-record-mcp
```

### Option 3 — build from source

```bash
git clone https://github.com/BetaNYC/nyc-record-mcp.git
cd nyc-record-mcp
npm install
npm run build
npm start
```

Run the test suite (builds first, then runs the Node test runner against `test/*.test.mjs`). It is offline: every test mocks the network, and it is what CI runs.

```bash
npm test
```

Live tests ask NYC Open Data, one small request per tool, and live in `test/live/`. They are never part of `npm test` or CI:

```bash
npm run test:live
```

The evaluation set, `eval/questions.json`, holds 13 realistic questions with answers found first by querying the dataset directly. `npm run eval` replays them offline from `eval/fixtures/` and writes `eval/results.json`; `npm run eval -- --record` asks NYC Open Data for any missing fixture (delete `eval/fixtures/` to re-record them all; the answers then change as the dataset grows). Results on 2026-12-30: 13 of 13 (12 of 13 on 2026-11-19). Q12 (a bid with an extension) and Q13 (a due date with no closing time) were added for the open-solicitation labels; their fixtures were built by hand from rows of a direct query on 2026-11-18, not recorded through the server (labeled `fixture` in the results), and each question fixes its own moment (`asked_at`). Before they were added the score was 9 of 11. Q02, a several-word keyword search, failed until 2026-12-30 because NYC Open Data did not answer it within 60 seconds; the search now asks another way, and Q02 was recorded live that day. Q03 ("which open solicitation closes soonest?") was first scored a pass, but its expected answer had closed at 10:00 that morning, before the question was asked at about 13:35; the fair score was 9 of 11 then too. Its check now asks only that every notice is still open at the time asked. The corrected query was recorded live through the server on 2026-11-19 at 09:29 New York time (`npm run eval -- --record`, then `asked_at` set to the time it printed), and Q03 passes. A question with no recording fails, and its entry in `eval/results.json` says why and how to record it. The replay fixes the server's clock at the moment the questions were asked (`asked_at` in `eval/questions.json`).

---

## Configuration

### Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "nyc-record": {
      "command": "npx",
      "args": ["-y", "@betanyc/nyc-record-mcp"]
    }
  }
}
```

With an optional app token:

```json
{
  "mcpServers": {
    "nyc-record": {
      "command": "npx",
      "args": ["-y", "@betanyc/nyc-record-mcp"],
      "env": {
        "SOCRATA_APP_TOKEN": "your_token_here"
      }
    }
  }
}
```

### Claude Code

Add it with the CLI:

```bash
claude mcp add nyc-record -- npx -y @betanyc/nyc-record-mcp
```

Or add to your project's `.mcp.json` (checked in, shared with your team):

```json
{
  "mcpServers": {
    "nyc-record": {
      "command": "npx",
      "args": ["-y", "@betanyc/nyc-record-mcp"]
    }
  }
}
```

---

## Notes from BetaNYC

This tool can show short notes from BetaNYC.

Urgent notes tell you when a data source is down, when maintenance is planned, or when there is a newer version. We recommend keeping these on. Without them, you may not know an answer is out of date.

News notes are limited. They share BetaNYC events and calls to take part, like NYC Open Data Week.

To turn off news, set BETANYC_NOTICES to "urgent". To turn off everything, set it to "off". The tool only downloads our list of notes. It never sends us your question.

| `BETANYC_NOTICES` | What shows |
|---|---|
| `all` (normal) | Urgent notes on every answer. News and new-version notes once each time your AI app connects, on an early answer, and in `about_betanyc` |
| `urgent` | The same, without news |
| `off` | Nothing, and the list is never downloaded |

In Claude Desktop, add it beside `command`:

```json
"env": { "BETANYC_NOTICES": "urgent" }
```

The list is public: [BetaNYC/mcp-notices](https://github.com/BetaNYC/mcp-notices). While in use, the server downloads [the file](https://betanyc.github.io/mcp-notices/notices.json) from GitHub at most once an hour, in the background. As with any download, GitHub sees your internet address. A note comes after the data, never inside it, and if the list cannot be read, the server keeps using the last copy it read, or shows nothing.

---

## Example usage

Once connected, you can ask your AI assistant things like:

- *"What RFPs are currently open from the Department of City Planning?"*
- *"What contracts did DCAS award this month?"*
- *"What public hearings about zoning were posted lately?"*
- *"What solicitations related to cybersecurity are still open?"*
- *"Show me all City Record notices from Parks Department in April 2026."*

---

## Data source

All data comes from the [NYC City Record Online dataset](https://data.cityofnewyork.us/City-Government/City-Record-Online/dg92-zbpx) on NYC Open Data, published by the NYC Department of Citywide Administrative Services (DCAS). The dataset is updated daily. Its notices go back to 2003. About 88% of them are "Changes in Personnel" listings (City staff appointments, departures and pay changes), which start in July 2013 and have no notice type, so the tools that pick notices by type never return them, while keyword, agency and date searches can be mostly personnel listings. [DATA-SOURCES.json](DATA-SOURCES.json) has the details.

---

## Related projects

If you're looking for broader access to NYC Open Data — or Socrata-powered portals in other cities — check out Nathan Storey's **[socrata-mcp-server](https://github.com/npstorey/socrata-mcp-server)**. It connects AI assistants to any Socrata portal with tools for dataset discovery and SoQL queries, including NYC, Chicago, San Francisco, and [New York State's open data portal](https://data.ny.gov) (data.ny.gov), among hundreds more. The SODA API pattern in this project was informed by Nathan's work.

## About BetaNYC

This project is built and maintained by [BetaNYC](https://beta.nyc), New York's
civic technology and open-data community. We work to improve lives in New York
through civic design, technology, data, and public-interest technology.

**Come do civic tech with us.** We run public events, meetups, and hands-on
data classes throughout the year — including [NYC School of Data](https://www.schoolofdata.nyc/)
and [CityCamp NYC](https://citycamp.nyc), and we host frequent civic-tech gatherings. See what's coming up on our
[events calendar](https://www.beta.nyc/events/).

**Sustain this work.** These MCP servers are free and open source. To help keep this work going and find BetaNYC's
tools, please consider [donating and becoming a Beta
Builder](https://beta.nyc/donate).

## Building on this? Tell us!

If you build something with this project, we'd love to hear about it. We can help other New Yorkers find it. BetaNYC publishes a weekly newsletter,
*This Week in NYC's Civic Technology and Open Data*.

- **[Subscribe to the newsletter](https://beta.nyc/newsletter)** to keep up with
  NYC civic tech, open data, and public-interest technology.
- **Built something, or found a story worth sharing?** [Submit a link for the
  newsletter](https://www.beta.nyc/newsletter-inbox/) and we'll consider it for
  an upcoming issue.

## Related BetaNYC MCP servers

BetaNYC maintains a suite of open-source MCP servers for NYC and NYS civic data.
See the full directory, with install details for each, at
**[beta.nyc/ai-tools](https://beta.nyc/ai-tools)**.

This server pairs directly with:

- **[nyc-checkbook-mcp](https://github.com/BetaNYC/nyc-checkbook-mcp)**: move from a procurement solicitation or award notice to the resulting registered contract, payments, and agency spending in Checkbook.

> **Working with the wider NYC Open Data portal?** This server reads the City Record
> dataset on NYC Open Data. To search the full catalog or run ad-hoc SoQL queries
> across other datasets, pair it with
> [socrata-mcp-server](https://github.com/npstorey/socrata-mcp-server)
> (`socrata-mcp-server` on npm), a third-party MCP by [Nathan Storey](https://github.com/npstorey).

---

## Contributing

Issues and pull requests welcome at [github.com/BetaNYC/nyc-record-mcp](https://github.com/BetaNYC/nyc-record-mcp).

---

## Releases

Releases are automated. Pushing a tag matching `v*` (e.g. `v1.0.2`) runs tests, verifies the tag matches the `package.json` version, publishes to npm with provenance, and creates a GitHub Release with generated notes. See [CHANGELOG.md](CHANGELOG.md) for version history, and [WHATS-CHANGED.md](WHATS-CHANGED.md) for the record written for everyone else. Requires the `NPM_TOKEN` repository secret.

**Release day.** A version bump merges with its `WHATS-CHANGED.md` entry headed `## Unreleased: Title` and its `CHANGELOG.md` heading undated (`## [X.Y.Z] - Unreleased`), the entry's MCP version linking to `CHANGELOG.md` with no anchor. On the day the tag goes on, make one commit that:

1. changes `## Unreleased: Title` to `## YYYY-MM-DD: Title` (same title, today's date in New York; `check` rejects a future date);
2. gives the `CHANGELOG.md` heading the same date (`## [X.Y.Z] - YYYY-MM-DD`);
3. adds the dated anchor to the MCP version link, computed with the script, never by hand: `python3 -c "import sys; sys.path.insert(0,'scripts'); import whats_changed as w; print(w.github_slug('[X.Y.Z] - YYYY-MM-DD'))"`;
4. runs `python3 scripts/whats_changed.py check WHATS-CHANGED.md --release`.

That commit may also reword the entry's body, since an entry counts as published only once it has a date, so no `Whats-changed-edit:` trailer is needed. Its title may never change, while Unreleased or when dated: CI checks it. Then tag that commit `vX.Y.Z` and push the tag. The Release workflow runs the same `check --release` before `npm publish` and stops while an Unreleased entry is left. A release that changes nothing a reader would notice (metadata only) gets no entry; its commit carries a `No-whats-changed: <reason>` trailer instead.

---

## Support our work

Freedom isn't free. [Support BetaNYC](https://beta.nyc/donate/).

## License

MIT License

Copyright (c) 2026 BetaNYC

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
