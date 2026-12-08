---
schema: 3
title: {{TITLE}}
key: {{KEY}}
area: {{AREA}}
kind: ops
health: green
phase: Setup
updated: {{DATE}}
summary: {{SUMMARY}}
now: {{KEY}}-1
---

## Waiting on you
- nothing

## Now
- Set up the runbook and baseline checks

## Next
- Automate recurring maintenance tasks

## Board
| ID | Type | Item | Priority | Stage | Status | Owner | Due | Next step | Note |
|---|---|---|---|---|---|---|---|---|---|
| {{KEY}}-1 | infra | Baseline checks and runbook | p1 | triage | doing | agent | — | Document the current setup | |
| {{KEY}}-2 | automation | Automate recurring checks | p2 | triage | todo | agent | — | Define the schedule | |

## Items
### {{KEY}}-1 - Baseline checks and runbook
Detail page for this row. Add lines such as `- doc: Runbook | docs/runbook.md`, `- cmd: Check | npm test`, or `- url: Dashboard | https://example.org` here (paths are relative to this file).

## Done recently
- {{DATE}} Created this STATUS.md

## Links
- (add links to runbooks, dashboards or live URLs here)
