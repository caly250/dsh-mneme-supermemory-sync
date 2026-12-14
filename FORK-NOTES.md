# fork: supermemory-sync

This is a **fork** of [slow-stack/mneme](https://github.com/slow-stack/mneme), branched at
tag `v0.8.16`, adding one opt-in capability on top of upstream.

## Branch
`feature/supermemory-sync`

## What it adds
An **in-process** bidirectional sync between the local dsh-mneme memory store and a
Supermemory cloud namespace (configurable; schema default is `default`).

- Runs **inside the plugin process** — no daemon, no startup shortcut, no console window.
  It starts with the host, stops with the host.
- Reuses an existing Antigravity Supermemory **OAuth** credential
  (`~/.supermemory-antigravity/credentials.json`) via that plugin's own token-refresh
  helper, so no API key is stored in this plugin's config.
- **Opt-in, default off** — upgrading changes nothing until `supermemorySync.enabled: true`.
- local→cloud: idempotent upsert as document id `mneme_<id>`, keyed on `updated_at`.
- cloud→local: pulls only external memories (filters out docs this bridge itself wrote,
  `sm_source: dsh-mneme`), imports via `service.saveWithDedupe`, watermarked in a state
  file so restarts never duplicate.
- All network/parse failures `warn` only — never throw into the memory main path.

## Files touched (vs upstream v0.8.16)
- `dsh-mneme/src/supermemory-sync.js` (new)
- `dsh-mneme/src/config.js` — `supermemorySync{}` schema + LIGHT_MODE_OFF entry
- `dsh-mneme/src/settings.js` — whitelist `supermemorySync.enabled`
- `dsh-mneme/src/api.js` — `NESTED_FLAG_PATHS` mapping
- `dsh-mneme/src/index.js` — wire on write hook + dispose on unload
- `dsh-mneme/test/supermemory-sync.test.js` (new), `dsh-mneme/test/api.test.js` (flag count)

## Enable
```yaml
# cordis.patch.yml
- id: dsh-mneme
  config:
    supermemorySync:
      enabled: true
      namespace: default
      intervalMinutes: 5
```

## Test
```
cd dsh-mneme && npm install && npm run sync && npm test
```
Upstream suite: 1700/1701 pass (the one miss is a pre-existing wall-clock perf assertion).
New suite: 6/6 pass.
