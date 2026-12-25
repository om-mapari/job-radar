# Syncing provider updates from the upstream checkout

Run all commands from `job-radar/` in PowerShell. The upstream checkout is `../career-ops` (read-only: never edit it or run git pull in it from here).
If you want newer upstream code, update that checkout yourself first, in its own window.
Copied files (`providers/`, `lib/`, `url-key.mjs`, `title-keywords.mjs`, `path-resolver.mjs`, ...) must never be edited by hand. `npm test` fails if one differs from the hash in `sync/manifest.json`.

## 1. Check the upstream checkout

```
git -C ..\career-ops status -sb
git -C ..\career-ops log -3 --format="%h %ad %s"
```

## 2. Protect your local work

The bot commits `data/*` to `main` every day, so a plain `git pull` often conflicts with local data.

```
git status --short       # anything uncommitted?
git branch backup-before-sync     # restore point; delete later with: git branch -D backup-before-sync
```

Commit your own work first. Use the noreply identity (public repo, do not use the real email):

```
git add -A
git -c user.name=om-mapari -c user.email=76249235+om-mapari@users.noreply.github.com commit -m "WIP before provider sync"
git -c user.name=om-mapari -c user.email=76249235+om-mapari@users.noreply.github.com pull --no-rebase --no-edit
```

If the pull conflicts, it should only be the four bot-written files. Keep the bot's version, because the next scan regenerates them:

```
git checkout --theirs data/all-open.md data/openings.csv data/openings.md data/seen.tsv
git add data
git -c user.name=om-mapari -c user.email=76249235+om-mapari@users.noreply.github.com commit --no-edit
```

If any other file conflicts, stop and resolve it by hand. Do not take "theirs" for your own files.

## 3. Preview the sync (writes nothing)

```
npm run sync -- --dry-run
```

Read the output:

| Section | Meaning | Action |
| --- | --- | --- |
| Added providers / tests | New files from upstream | Normal |
| Changed | Existing copied files updated | Normal |
| Removed upstream | Upstream deleted a file | Search job-radar for imports of it. A mention in a comment is fine. |
| NEW SUPPORT FILES | New files outside `providers/` | Review each one (step 4) |
| Provider tests not copied | Tests that depend on career-ops files | Expected, nothing to do |

If the dry run says a copied file was edited locally, do not use `--force` blindly. Find out why, since it will throw those edits away.

## 4. Review new support files

For each file listed under NEW SUPPORT FILES, scan for risky calls:

```
Select-String -Path ..\career-ops\lib\<file>.mjs -Pattern "child_process|exec|spawn|fetch\(|writeFile|process\.env|eval\("
```

Pure helpers (parsing, text, lookup tables) are fine. Anything that runs commands, writes files, or calls the network needs a closer read before you continue.

## 5. Run the sync

```
npm run sync                          # when no new support files
npm run sync -- --allow-new-support   # after you reviewed them
```

## 6. Verify

```
npm test                  # all suites must pass (includes the manifest hash check)
npm run validate          # every enabled company still resolves to a provider
npm run scan -- --dry-run --company "SomeCompany"   # spot check one or two live
```

A full dry-run scan can take many minutes with a large company list. Run it in the background or check a few companies instead. Make sure the dry run leaves `data/` untouched (`git status --short data`). If it changed, restore with `git checkout -- data`.

## 7. Check that your own files were not touched

```
git diff --stat <your-last-commit> -- radar scan.mjs portals.yml config .github AGENTS.md README.md
```

The sync should only change `providers/`, `lib/`, the copied top-level files, `tests/providers/`, `tests/fixtures/` and `sync/manifest.json`.

## 8. Commit and push

```
git add -A
git -c user.name=om-mapari -c user.email=76249235+om-mapari@users.noreply.github.com commit -m "Sync providers from upstream <short-hash>"
git pull        # the bot may have pushed again
git push
```

Keep your own changes in a separate commit from the sync commit. Confirm before pushing.

## 9. After pushing

- If you enabled new companies or the provider behaviour changed a lot, re-baseline so old postings do not appear as "New": `gh workflow run scan.yml -f baseline=true`
- Watch the run: `gh run list --limit 5`, then `gh run watch <id>`
- Delete the restore point once everything is fine: `git branch -D backup-before-sync`

## Rollback

Not pushed yet:

```
git reset --hard backup-before-sync     # drops everything after the backup point
```

Already pushed: use `git revert <sync-commit>` instead of rewriting history.

## Other sync flags

| Flag | Use |
| --- | --- |
| `--dry-run` | Compare only, write nothing |
| `--allow-new-support` | Allow new files outside `providers/` |
| `--upstream <path>` | Use a different upstream checkout |
| `--force` | Overwrite locally edited copied files (destructive) |
| `--check` | Verify manifest hashes and imports; used by `npm test` |
