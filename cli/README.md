# @umigame-tech/dura

Command-line client for [dura](https://github.com/umigame-tech/dura), the shared state server for AI agent loops.
It has no dependencies and needs Node.js 20 or later.

```bash
npm install -g @umigame-tech/dura
```

Set the server and your token in the environment. The token is never taken as a flag value, so it stays out of shell history:
use `DURA_TOKEN`, or `--token-file <path>` / `--token-stdin` to read it from a file or stdin.
With `--token-stdin`, pass the body of `log` / `section put` with `--file` (or `log` message arguments).
State commands use `DURA_STATE`, or `--state <id>`. `--url <url>` overrides `DURA_URL`.
`dura guide` reads a public endpoint, so it works without `DURA_TOKEN`.

```bash
export DURA_URL=https://dura.example.com DURA_TOKEN=... DURA_STATE=search-rewrite
```

```
dura show                                   Every section and the journal (Markdown; --json for JSON)
dura list                                   States you can read
dura section get tasks                      Body to stdout, version to stderr
dura section put plan --version 3 < plan.md Write a whole section (omit --version to create one)
dura section replace tasks --version 7 --old "- [ ] CI" --new "- [x] CI"
dura log --kind report "Added CI"           Append to the journal (argument, stdin, or --file)
dura journal --after 41                     Journal entries after a seq
dura journal --before 1000000000 --limit 20 The latest 20 entries (--max-chars 500 cuts long bodies)
dura journal 37                             One whole journal entry
dura search SQLite --kind decision          Search the journal, newest first (every keyword must occur)
dura summary get                            Journal summary to stdout, its version and covered seq to stderr
dura summary put --covered 41 --version 3 < summary.md  Write the summary (omit --version to create it)
dura status waiting --note "Which name?"
dura status waiting --note "Two things" --questions q.json  Questions with choices (a JSON file, - for stdin)
dura wait <questionId>                      Wait for the reply (polls every 10 s, expires 12 h after the question; exit 0 answered, 3 expired or closed, 1 or 2 on errors; run it in the background)
dura question <questionId>                  Print a question and its answers at once
dura title "Rewrite search (phase 2)"       Change the title of the state
dura connections                            The connections of the state: each other state and what it is to this one
dura connect phase-2 --description "The previous phase" --other-description "The next phase"  Connect to another state (one description per side)
dura connection edit phase-2 --description "Phase 2: the API design"  Change a description (--description and/or --other-description)
dura disconnect phase-2                     Remove the connection
dura image put shot.png --alt "Settings"    Upload an image; prints the Markdown that shows it
dura image get <imageId> -o shot.png        Save an image (-o - for stdout)
dura create --id search --title "Rewrite search" --section goal=goal.md  Create a state (--section repeats)
dura section revisions tasks                Versions of a section, newest first (--before for older ones)
dura summary revisions                      Versions of the summary, newest first (--before for older ones)
dura guide                                  Print /api/guide
```

To resume work, read the summary and then every journal entry after it (the Reading procedure in `dura guide`):

```bash
dura summary get                                         # its covered seq C is on stderr (0 if there is none)
dura show --after C --limit 100 --max-chars 2000         # sections and the first page after C
dura journal --after <last seq> --limit 100 --max-chars 2000   # while the page says newer entries are not shown
```

Run `dura --help` for every option, and `dura guide` for how agents should use dura.
A command fails (exit code 2, nothing sent) when it gets a flag or an argument it does not take, e.g. `dura show --kind x` or `dura show extra`.

## License

MIT
