# Agents

An agent is a part of JobPilot that acts for a user without a click. Each run is one agent acting as one user (`agent_id` + `user_id`), with that user's data and rights and no more.

| `agent_id` | What it does |
|---|---|
| `scorer` | Scores new jobs against saved searches and queues matches |
| `coach` | Suggests one search change after a week without matches |
| `preparer` | Reads the job page for matches (searches with automatic preparation on) |
| `filler` | Starts form fills for review (searches with automatic filling on) |
| `assistant` | AI assistants the user connected with an access token ([remote-apply.md](remote-apply.md)): search jobs, send job links |
| `navigator` | Asks the user's own decision model for the next button on a form ([step-chooser.md](step-chooser.md)) |

**Why one user per run:** agents serve everyone, but a run only ever holds one person's data, so a mistake can't put one person's CV in another's application, and every record has one owner.

## Who can switch one off

An agent acts only when all three allow it:

1. **Server:** `/admin` → *Agents* → *Turn off* stops it for everyone.
2. **Admins, per user:** *Block for this user*. The user sees "Turned off by JobPilot" and can't lift it. Admins can only do this to lower roles.
3. **The user:** `/dashboard` → *Your agents*.

Everything is on by default. The switches add to the per-search consents ([pipeline.md](pipeline.md)); turning an agent on never gives consent. For `assistant`, off means its tokens are refused at once. They cover automatic work only: a fill or scoring the user starts by hand still runs, and work already started finishes.

`agentAllowedSql` (`packages/agents/src/agent-service.ts`) is part of the worker's own queries, so a switched-off agent never picks up the work. Runs are in `agent_runs` for 30 days.
