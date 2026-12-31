# Rehearse

> Working title. In early development.

See what a code change will break before you merge it. Rehearse records real requests to your app, replays them against the old and new code, and shows what changed.

```
50 of 50 requests replayed. 47 matched, 3 changed.

#30 POST /carts/6/checkout
  $.total_cents: 5123 -> 5121
```

## Try it

Needs Node.js 24 or later, pnpm, Docker and Git.

```sh
pnpm install
pnpm test        # unit tests
pnpm test:e2e    # records the demo shop, then replays it against several branches
pnpm bench       # speed and overhead, about two minutes
```

On your own app, from its folder. Put `packages/cli/src/main.ts` on your path as `rehearse`, or call it with `node`:

```sh
rehearse record --name checkout --db postgres://localhost/shop -- node server.js
# use the app, then press Ctrl+C
rehearse run --recording checkout --base main --candidate my-branch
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

## Current limits

- **Use made-up data only.** Recordings hold full requests and a full database copy, and are not encrypted yet.
- Requests that overlapped are replayed one after another, so bugs that need overlap are not found.
- IDs are matched in JSON and form fields named like `id`, `cart_id` or `cartId`, in URLs, and in cookies. IDs inside other text are not.
- The app must read `DATABASE_URL` and `PORT`, use PostgreSQL 17 or older through `pg`, and take all its requests from one process.
- Replays need Linux with Docker. The app runs in the `node:<version>-slim` image, so its start command and any native packages must work there.
- Start `rehearse run` with the same environment variables as the recording, such as service addresses.
- Outgoing calls are recorded when made with `fetch`, `http` or `https`. Other connections are blocked during a replay, but not answered.
- Only the first attempt of a failing job is replayed, and job queues other than `pg-boss` are not waited for.
- Both versions use the packages installed in your working folder, so changed dependencies are not tested.
