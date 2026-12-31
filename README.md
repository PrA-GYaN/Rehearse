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

Exit codes: `0` no differences, `1` differences found, `2` the rehearsal itself failed.

## Current limits

- **Use made-up data only.** Recordings hold full requests and a full database copy, and are not encrypted yet.
- **Outside services are not blocked yet.** A replayed app that sends emails or charges cards will really do it.
- IDs created during a replay are not matched yet, so random IDs and login tokens don't work.
- The app must read `DATABASE_URL` and `PORT`, use PostgreSQL 17 or older through `pg`, and take all its requests from one process.
- Both versions use the packages installed in your working folder, so changed dependencies are not tested.
