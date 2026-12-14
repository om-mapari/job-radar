# job-radar: agent instructions

job-radar checks a list of tracked companies for new openings and writes them to `data/openings.md`. The runtime is script-only. The user reads the results and applies by hand.

## Hard rules

- **No AI at runtime.** `scan.mjs`, the sync script and the GitHub Actions workflows must never call a model or need an API key. An agent is used only for the maintenance tasks below.
- **Never apply on the user's behalf.** No form filling, no sending, no submitting.
- **README stays self-contained.** Do not mention where the copied provider code came from in `README.md`. The upstream path belongs only in this file and under `sync/`. License attribution lives in `LICENSE` and `THIRD_PARTY_NOTICES`.
- **Copied files are not edited in place.** Everything listed in `sync/manifest.json` is overwritten by the sync, and `npm test` fails if one differs from its recorded hash. Fix problems upstream, or add the behaviour in our own files.
- **Public repo.** Never commit secrets, CV files or personal documents.
- **Keep it small.** No tracker, no CV, no evaluation, no application features. Ask before adding scope.

## What is ours and what is copied

| Ours (edit freely) | Copied (managed by the sync) |
| --- | --- |
| `scan.mjs`, `validate-config.mjs`, `list-providers.mjs` | `providers/*` |
| `radar/*` | support files listed in `sync/manifest.json` (`lib/*`, `url-key.mjs`, `title-keywords.mjs`, ...) |
| `portals.yml`, `config/profile.yml`, `data/*` | provider tests: `tests/providers/*` and the fixtures they read |
| `sync/*`, `tests/helpers.mjs`, `tests/run.mjs`, `tests/radar.test.mjs`, `tests/sync.test.mjs` | |

Our code reaches the copied code only through: `providers/_registry.mjs` (`loadProviders`, `resolveProvider`), `providers/_http.mjs` (`makeHttpCtx`), `providers/_connection-scope.mjs` (`withConnectionScope`), `lib/board-truncation.mjs` (`boardTruncation`), `url-key.mjs` (`canonicalJobKey`, `normalizeUrl`) and `title-keywords.mjs` (`buildTitleFilter`). If the sync changes one of those, run the radar tests first.

## Upstream

The provider code is copied from a local checkout. Its path and the commit last synced are in `sync/manifest.json` (`upstream_path`, `upstream_sha`). `upstream_dirty: true` means the copied files had uncommitted changes upstream at sync time.

## Playbook: sync providers

Run when the user asks to update providers, or to pick up a fixed or new provider.

1. Make sure the upstream checkout is the version wanted (`git -C <upstream_path> log -1`). Do not change the upstream checkout.
2. `npm run sync -- --dry-run` and read the report: added and changed providers, new support files, removed files, local edits, tests not copied.
3. Act on what it says:
   - **Only providers and tests changed:** run `npm run sync`, then `npm test`.
   - **NEW SUPPORT FILES:** the providers now import a file outside `providers/`. Open each one. Accept it (`npm run sync -- --allow-new-support`) only if it is small, needs no new npm package and has no tracker, pipeline, plugin, browser or AI code. If it drags those in, do not accept it. Tell the user which provider needs it and skip or adapt that provider instead.
   - **LOCAL EDITS:** a copied file was changed here. Find out why (`git log -p -- <file>`). Move the change into our own code if it is still needed, then `npm run sync -- --force`.
   - **npm package not in package.json:** add it to `package.json` with the version upstream uses, then `npm install`, then sync again.
   - **blocked support file:** an import reached a file the sync refuses (tracker, pipeline lock, plugins, evaluators, generators). Do not force it. Report it to the user.
4. `npm test`. Fix failures in our own files, never in copied ones.
5. Run `npm run validate` and `npm run scan -- --dry-run` against the real `portals.yml` to confirm the user's companies still resolve and return postings.
6. Commit the sync as its own commit, e.g. `Sync providers from upstream <short sha>`.

`npm run sync -- --check` verifies the local tree without needing upstream. `npm test` runs it.

## Playbook: add a company

1. Add an entry to `portals.yml`. Prefer the company's public careers URL; the provider is detected from it.
2. `npm run validate`. If no provider recognizes it, find out which job-board software the company uses (look at the careers page URL and its network calls) and set `provider:` to a matching id from `npm run providers -- --list`.
3. `npm run scan -- --dry-run --company "<name>"` and check the postings look right.
4. If no provider fits, follow "Playbook: new provider" below.

## Playbook: new provider

Providers are written upstream, not here, so every other install gets them too.

1. Check upstream first: `git -C <upstream_path> log --oneline -- providers | head`. If the provider already exists there, just sync.
2. If it does not, tell the user. Writing a provider is a change to the upstream project, which the user decides separately. Do not add files to `providers/` here: the sync would overwrite or flag them.
3. When it lands upstream, follow "Playbook: sync providers", then add the company entry.

## Playbook: a company stopped working

1. `data/openings.md` lists it under "Could not check" with the reason.
2. `npm run scan -- --dry-run --company "<name>"` to reproduce.
3. Typical causes: the company moved to another job-board software (change `provider:` and `careers_url`), the board slug changed, or the provider broke because the site changed. The last one is fixed upstream, then synced.
   If the failure is HTTP 429 with a `cf-mitigated` challenge, try `transport: curl` (or `auto`) on the entry. It needs curl installed. `radar/curl-transport.mjs` is our own file, not copied.
4. Postings for a failed company are never closed, so no cleanup is needed.

## Operations

- The workflow `scan.yml` runs once a day and on demand (Actions tab, "Run workflow"; tick `baseline` to re-baseline). It commits only `data/seen.tsv`, `data/openings.md`, `data/all-open.md` and `data/openings.csv`.
- GitHub disables scheduled workflows on a public repo after 60 days without repository activity. The daily report carries the date, so each run commits. I have not verified that a commit made with the workflow token counts as activity. If runs stop, re-enable the workflow in the Actions tab.
- `test.yml` runs `npm test` on pushes and pull requests. It is separate from the scan so a test failure never blocks the daily scan.
