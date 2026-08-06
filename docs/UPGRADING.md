# Upgrading a fork

**Audience: the AI agent working in a fork of this repo.** You are reading a
copy, not a dependency — there is no `npm update`. This page tells you what
exists above what you have, and how to adopt it without breaking anything.

## Find your level

```bash
npm run operation:list
```

Every line is prefixed `L1`, `L2`, or `L3`. If you see only `L1`, this install
is on the records model: properties and atomic memories. That is a complete,
supported configuration — nothing about it is deprecated.

## What each level adds

| Level | Adds | Adopt it when |
|---|---|---|
| **1 — Records** | properties + atomic memories | always present |
| **2 — Documents** | corpus ingestion, encounter records, account dossiers | you have transcripts, contracts, or long threads that atomic extraction shreds |
| **3 — Graph** | relationship intelligence across records | you need to answer questions about *connections* — who champions what, what a departure exposes |

Levels compose. Adopting L2 changes nothing about your L1 operations.

Pulling changes that add collection properties (e.g. a manifest gaining a new field) does not
reach your org by itself — run `npm run setup:diff` to see what would change, then
`npm run setup` (or `crm-agent setup apply`) before operations depending on those properties
behave as documented.

## Adopting a level

Levels are provisioned from manifests, not code. Once implemented, adopting
one will be the setup command you already use:

```bash
crm-agent setup diff  --level 2   # what this org is missing
crm-agent setup apply --level 2   # provision it
```

**Not implemented yet.** The `--level` flag lands with the document layer
(Component 1). Until then, running either command above exits with a Node
argument-parsing error (`ERR_PARSE_ARGS_UNKNOWN_OPTION`) and a raw stack
trace, not a helpful message — that is a known gap, not something broken in
your fork.

`setup diff --level` reports the doc types, tags, and relation types the level
requires that this org lacks. It changes nothing.

## Backing out

There is no `setup un-apply`, by design. To revert:

1. Stop running the level's operations. They are additive — no L1 operation
   depends on them.
2. If you want the data gone, delete the documents they created with
   `deleteResource({ type: 'document' })`.
3. Doc types and relation types left provisioned on the org are inert. Leaving
   them costs nothing.

## What never changes

Adopting a level does not change any command, any flag default, any required
environment variable, or the `personize_*` fields provisioned in your CRM.
