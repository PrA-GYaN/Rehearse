# Rehearse

> Working title. In early development.

See what a code change will break before you merge it. Rehearse records real requests to your app, replays them against the old and new code, and shows what changed.

```
50 of 50 requests replayed. 47 matched, 3 changed.

Finding 1: same data, different result (3 requests)
Both versions had the same data, but saved other values at src/app.ts:83. The change is in the code before it, after src/app.ts:78.

#30 POST /carts/6/checkout
  $.total_cents: 5123 -> 5121
```

## Try it

Needs Node.js 24 or later, pnpm, Docker and Git.

```sh
pnpm install
pnpm build       # the report pages
pnpm test        # unit tests
pnpm exec playwright install chromium   # once, for the tests of the report
pnpm test:e2e    # records the demo shop, then replays it against several branches
pnpm bench       # speed and overhead, about two minutes
pnpm bench:trust # false alarms and planted bugs, about 200 requests
```

On your own app, from its folder. Put `packages/cli/src/main.ts` on your path as `rehearse`, or call it with `node`:

```sh
rehearse record --name checkout --db postgres://localhost/shop -- node server.js
# use the app, then press Ctrl+C
rehearse run --recording checkout --base main --candidate my-branch
rehearse open    # shows the results in your browser
rehearse list    # your recordings, with their date, number of requests and size
rehearse delete checkout   # shows what will be removed, and asks first
```

Exit codes: `0` no differences, `1` differences found, `2` the rehearsal itself failed or can't be trusted.

## How logins and IDs are replayed

- **Time:** the app's clock and the database clock both start each request at the moment it was recorded, so old sessions still work.
- **Randomness:** `Math.random`, `crypto.randomUUID`, `crypto.randomBytes` and similar give both versions the same values. This only works in replay mode, which needs a one-time key and refuses to start when `NODE_ENV=production`.
- **IDs and tokens:** when a replay creates a different ID or session token, Rehearse swaps it into the later requests that used the recorded one. A cart ID is only swapped where a cart ID belongs, never into a quantity.
- **Outside services:** a replayed app runs in a container with no network at all. Its HTTP calls go to a stand-in that gives the recorded answers, so no card is charged and no email is sent.
- **Background jobs:** after each request, Rehearse waits for the `pg-boss` jobs it started, up to 30 seconds.
- **Trust check:** the old version's replay is also compared with the recording. If fewer than 95% of requests give the recorded answer, the report starts with a warning, and finding no differences no longer counts as a pass.

## What is compared

- **Responses:** status, JSON body, cookies and selected headers
- **Outgoing calls:** address, content and number, so a duplicate charge or an unsent email is found
- **Background jobs:** how often each one ran or failed
- **The final database:** row by row, so a missing write is found even when no response shows it

If your change has a migration, add `--migrate "<command>"`. New tables and columns are listed separately, not counted as differences.

## How a cause is found

Rehearse lines up the queries and outgoing calls that both versions made for a request, and looks for the first one that is not the same:

| Finding | Meaning |
|---|---|
| **Different data** | The same query found other rows. If an earlier request wrote them, that request is the cause. If none did and there was a migration, the migration is |
| **Different query** | The query was changed, or asks for something else |
| **Missing or extra step** | One version made a write, call or job that the other did not |
| **Same data, different result** | Everything before was the same, so the change is in the code in between |
| **Unknown** | The recorded steps don't explain it |

When changed JavaScript or TypeScript code is behind a finding, Rehearse also names the first line that gave another value:

```
First different line: src/pricing.ts:7
  total: 1234 -> 1235
```

For this it replays the requests up to the first affected one again, twice with the old version and once with the new one. This time it notes the values in the changed files, so a rehearsal with differences takes longer. One without differences does not. It names no line when the evidence is not clear, when the cause is in a file that did not change or in a package, or when the code was compiled or bundled before it ran.

Differences with the same cause are one finding. Requests that fail only because an earlier one did are listed with that one.

## When "nothing changed" is not enough

Two warnings appear even when every answer was the same. They don't change the exit code.

- **Changed lines that never ran.** No recorded request reached them, so the rehearsal says nothing about them. Rehearse also lists changed files that the app never loaded.
- **Extra queries.** A request now runs the same query at least three times, and at least twice as often as before, such as one query for every row of a list.

## The report

`rehearse open` shows saved rehearsals in your browser. From the summary you can go to a finding, to its simplest example, and to both versions side by side: every query and call, with the first difference marked, and the two answers. Each page has its own link.

Results are saved in `.rehearse/results.db`, a local file. The report only reads it, and only answers on your own computer.

## On a pull request

In GitHub Actions, add `--comment` to `rehearse run`. The pull request then gets one comment with the result, the causes and the changed lines that never ran, and every push updates it. If the rehearsal fails, the comment says so instead of keeping an older result.

```yaml
permissions: { contents: read, pull-requests: write }
steps:
  - uses: actions/checkout@v4
    with: { fetch-depth: 2, persist-credentials: false }   # HEAD^1 is then the version that the pull request changes
  # install, and record requests on the old version
  - run: rehearse run --recording checkout --base HEAD^1 --candidate HEAD --comment
    env: { GITHUB_TOKEN: '${{ github.token }}' }
```

[This repository's own workflow](.github/workflows/rehearse.yml) is a complete example.

The comment names routes, fields, files and lines. It never shows recorded values, queries or the app's output, but the log of the run does, without the hidden ones. Pull requests from forks can't be commented on, because GitHub gives them no write access. Their summary is on the page of the run.

## What is ignored

A tool that ignores too much finds nothing, so every report lists each ignored field, the reason and how often it happened.

- **Timestamps** less than 5 seconds apart, and random IDs and tokens that both versions created.
- **Noise:** when something differs, the old version is replayed a second time. A field that changes between two runs of the same code is ignored on that route, but it must still exist and keep its type.
- **Never ignored automatically:** prices, amounts, quantities, statuses and other fields with such names.
- **Your own rules**, in `rehearse.config.ts` in the folder where you run Rehearse. Each needs a reason:

```ts
export default {
  ignore: [{ route: 'GET /products/*', field: '$.version', reason: 'build number' }],
  unordered: [{ route: 'GET /products', field: '$[].tags', reason: 'tags have no order' }],
  protect: ['points'],   // never ignored as noise
  secrets: ['phone'],    // never shown
}
```

## Passwords and tokens

A login can't be replayed without its password, so recordings hold secrets. They are encrypted with a key in `~/.config/rehearse/key`, or in `REHEARSE_SECRET` (64 hexadecimal characters). Without that key a recording can't be opened. Reports show `(hidden)` instead of passwords, tokens, cookies and the fields you list, also where they appear inside other text. Secrets shorter than 6 characters are only hidden in their own field.

## How it is tested

`bench/bugs` holds 20 planted bugs and `bench/refactors` 5 harmless changes. They were written before the comparison was tuned. `bench/warnings` holds 4 changes that give the same answers but need a warning, 2 of them set aside. Unchanged code and harmless changes must give no warning at all. Eight of the bugs are set aside: they are only used to measure, and the benchmark never shows why one was missed. It also checks that the recorded requests reach every bug, and that the first finding shows the right cause, which was written down before Rehearse could look for causes. The exact lines were written down in the same way.

## Current limits

- **Use made-up data only.** Personal data, such as names and email addresses, is not masked in reports or in the log. A pull request comment shows no values, but does show addresses such as `/users/jane`.
- Requests that overlapped are replayed one after another, so bugs that need overlap are not found.
- IDs are matched in JSON and form fields named like `id`, `cart_id` or `cartId`, in URLs, and in cookies. IDs inside other text are not.
- The app must read `DATABASE_URL` and `PORT`, use PostgreSQL 17 or older through `pg`, and take all its requests from one process.
- Replays need Linux with Docker. The app runs in the `node:<version>-slim` image, so its start command and any native packages must work there.
- Start `rehearse run` with the same environment variables as the recording, such as service addresses.
- Outgoing calls are recorded when made with `fetch`, `http` or `https`. Other connections are blocked during a replay, but not answered.
- Only the first attempt of a failing job is replayed, and job queues other than `pg-boss` are not waited for.
- Lines can only be checked when Node runs your source files directly. Code that was compiled or bundled first is listed as not checked.
- Both versions use the packages installed in your working folder, so changed dependencies are not tested.
