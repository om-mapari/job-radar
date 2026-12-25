# job-radar

A small, script-only tool that checks a list of companies for new job openings and writes what it finds to a Markdown file. It makes no AI calls. You read the file and apply yourself.

## How it works

1. `portals.yml` lists the companies you track and the job-title keywords you care about.
2. `scan.mjs` asks each company's public job board (an API, a feed or a public page) for its current postings.
3. Postings whose titles match your keywords (and, if you set `location_filter`, whose location is allowed) are compared with `data/seen.tsv`, the list of postings already seen.
4. Three report files in `data/` are rewritten:
   - `openings.md`, the daily read:
     - **New in the last 7 days**, a table with the date first seen, the date the board says it was posted (when it gives one), the location and the title keyword that matched
     - **Companies**, one row per company: its job board, how many postings the board listed, how many match, how many are new, and whether the board was read completely
     - **Recently closed**
     - **Could not check**, for companies whose board failed to load
     - **Read in part**, for boards that could only be read partly
   - `all-open.md`, every open matching posting, grouped by company, newest posted first
   - `openings.csv`, the same postings one per row. GitHub shows it as a table with a search box, and it opens in a spreadsheet.
5. A GitHub Actions workflow (`.github/workflows/scan.yml`) runs this once a day and commits the updated files in `data/`.

A posting counts as closed only after it is missing on two separate days and the whole board was read. A company that fails to load never closes anything.

## Setup

Requires Node.js 22 or newer.

```bash
npm install
npm test
```

Edit `portals.yml` with your companies and keywords, then check it:

```bash
npm run validate     # lists which provider handles each company
npm run providers    # how many providers are available (add -- --list for their ids)
```

## Running

```bash
npm run baseline                # first run: mark everything open as already seen
npm run scan                    # normal run: list only what is new
npm run scan -- --dry-run       # print matching postings, write nothing
npm run scan -- --company Name  # scan one company
```

The first run on a fresh checkout is a baseline automatically, so the report is not flooded with every posting that is already open.

## Experience cutoff

Set `experience_filter.drop_at_or_above` in `portals.yml` to apply the same experience cutoff to all companies. At `5`, a stated overall requirement of five or more years hides a posting from the reports, while `4–8 years` stays visible. The scanner keeps open jobs in its state so changing the setting can bring a posting back into view. Openings with an unknown overall requirement stay visible, and the CSV shows `min_years` when the scanner found a clear minimum.

The scanner reads available listing descriptions first. Where a provider has a detail reader, it uses the detail API or public job page over HTTP and caches successful lookups. For IBM, the scanner checks the job page’s Years of Experience field with Playwright when the search API has no clear minimum. The scheduled workflow installs Chromium. For local scans, run `npx playwright install --only-shell chromium` after installing the project dependencies.

The scan uses public descriptions supplied by the board. It can also read public details from supported boards within the company scan budget. IBM’s short search previews leave its overall requirements unknown.

## Adding a company

Add an entry to `tracked_companies` in `portals.yml`:

```yaml
- name: Example Co
  careers_url: https://job-boards.greenhouse.io/exampleco
```

The provider is picked from the URL. If `npm run validate` says no provider recognizes it, set `provider:` yourself (see `npm run providers -- --list`) or ask for a new provider.

### Boards behind Cloudflare

Some boards answer Node's TLS handshake with HTTP 429 and a `cf-mitigated` challenge. For those, add a `transport` key to the entry:

```yaml
- name: Example Co
  careers_url: https://example.com/careers
  transport: curl
```

- `curl` fetches every request for that board through the system curl (`curl.exe` on Windows). curl must be installed and on your PATH.
- `auto` uses the normal transport and retries through curl only after a Cloudflare challenge.
- Without the key, the normal transport is used.
- Untested on GitHub Actions: Cloudflare may block datacenter IPs, so the daily scan can still fail for these boards.

## Layout

| Path | Purpose |
| --- | --- |
| `portals.yml` | companies, title keywords, settings |
| `scan.mjs`, `validate-config.mjs` | command-line entry points |
| `radar/` | config checks, scanning, state and report code |
| `providers/`, `lib/`, root support files | job-board readers (listed in `sync/manifest.json`) |
| `data/` | `seen.tsv` (state), `openings.md` (the daily report), `all-open.md` and `openings.csv` (every open posting) |
| `tests/` | test suites |

## Notes

- If you publish this repository, `portals.yml` and `data/` are visible to anyone. Put only what you are comfortable sharing in them.
- On a public repository, GitHub disables scheduled workflows after 60 days without repository activity. The report carries the date, so each daily run produces a commit. If the schedule ever stops, re-enable the workflow from the Actions tab.
