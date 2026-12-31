# Claude agents and the orchestrator

Mission Control can hand backlog issues to Claude Code agents running on your own machine (a laptop or a cloud VM) and keep watch over them until each PR is ready to merge.

```
Mission Control (web app)            GitHub (issues, labels, comments)               Your agent host
─────────────────────                ─────────────────────────────────               ────────
Send to Claude ───────────────▶ mc:queued + agent-request comment ◀──── orchestrator polls every 60 s
                                                                          │ dependency gate (blocked-by, sub-issues)
                                                                          │ start.sh <n> → worktree + branch + claim
                                                                          │ claude -p (author agent, headless)
                                agent:<name>, agent-state:* ◀─────────────┤ watches: stalls, crashes, no PR
                                PR opened by the agent ──────────────────▶│ 3 fresh reviewers per head commit
                                review:<kind>:<verdict>, PR comments ◀────┤ findings + CI failures → author, up to N rounds
Orchestrator card, pips, ◀───── mc:orchestrator heartbeat issue ◀─────────┘ then ready (you merge) or needs-you
amber beacons
```

Nothing has to reach your agent host from the internet, and the orchestrator never merges unless you turn on `autoMerge`.

## 1. Turn it on for a repository

Add an `agents` block to the repo's `.github/control-center.json`:

```json
"agents": {
  "dispatch": true,
  "maxParallel": 3,
  "effort": "high",
  "start": "scripts/agent/start.sh {n}",
  "maxFixRounds": 2,
  "stallMinutes": 30,
  "claudeArgs": ["--permission-mode", "acceptEdits", "--allowedTools", "Bash(make:*)", "Bash(git:*)", "Bash(gh:*)"],
  "reviewers": {
    "spec": { "sources": ["docs/product/product-spec.md", "docs/product/decisions.md"] },
    "ui":   { "sources": ["docs/design/ui-spec.md", "docs/design/screens.md", "docs/design/prototype/index.html"], "instructions": "Start the app with make dev." },
    "code": { "sources": ["CLAUDE.md", ".claude/rules/*.md", "docs/engineering/*.md"], "skills": ["code-review", "security-review"] }
  }
}
```

| Setting | Meaning |
|---|---|
| `dispatch` | Shows **Send to Claude** in Mission Control. |
| `trustedCommenters` | GitHub logins whose comments count although they can't write to the repository, e.g. `["pam"]` for a product manager with read access. See [Whose comments count](#whose-comments-count). |
| `maxParallel` | Agents that run at once on each orchestrator host (default 3; a host can override it with `--max-parallel`). Each agent has its own worktree, dev server and Docker stack, so memory, your Claude plan's limits and CI capacity set the real ceiling. |
| `hostMaxParallel` | Agent slots per host, by the host name its heartbeat shows, e.g. `{ "build-box": 5, "dev-mac": 0 }`. It wins over `maxParallel` and the host's `--max-parallel`, and is read on every check, so you can slow a host down (or stop new starts with 0) without restarting or redeploying it. Running agents finish; only new starts wait. |
| `hosts` | What each host is, by the host name its heartbeat shows: `{ "build-box": { "tags": ["linux"], "maxParallel": 5 } }`. Tags let an issue ask for a kind of machine. `maxParallel` here wins over `hostMaxParallel`. See [Which machine builds an issue](#which-machine-builds-an-issue). |
| `assign` | Rules that send issues with a label to a machine: `[{ "label": "area:ios", "host": "macos" }]`, where `host` is a host name or a tag. An issue's own `mc:host:` label wins. |
| `assignFallbackMinutes` | How long an issue waits for a machine that is offline before any host may take it. Unset: it waits. |
| `issueScope` | Whose issues each host works on: `"all"` (default), `"mine"` (issues opened by the GitHub account the host's `gh` is signed in as) or a comma list of GitHub logins (`"alice,bob"`). A label `mc:owner:<login>` hands an issue to that person instead of its author. A host's `--issues` flag wins. With a scope, a host starts and auto-dispatches only its people's issues and leaves the rest queued for their own hosts. See *Each person's hosts run their own issues* below. |
| `maxWorktrees` | Most runs on one host at once, including ones waiting for review, the repair queue or you (default 9, the template start script's limit). Each run keeps its worktree until its PR merges, so no new agent starts past this, instead of the start command failing. |
| `repairLanes` | Failing PRs fixed at once across all hosts (default 1). A free lane goes only to a PR whose files touch no PR already being fixed, so parallel fixes don't conflict. |
| `repairMaxMinutes` | A PR gives its repair lane back after this many minutes while its agent isn't fixing (its PR is in review or waiting), if others are waiting. It queues again if it fails. Default: no limit. |
| `effort` | Claude Code effort level for every author, reviewer and decision-scribe run: `low`, `medium`, `high`, `xhigh` or `max` (default `high`). Passed as `--effort`, unless `claudeArgs` (or a reviewer's own `claudeArgs`) already sets one. One issue can override it with an `mc:effort:` label (below). |
| `model` | Claude model for every author, reviewer and decision-scribe run, such as `claude-opus-5-5`. Passed as `--model`, unless `claudeArgs` (or a reviewer's own `claudeArgs`) already sets one. Default: Claude Code's own default model. One issue can override it with an `mc:model:` label (below). |
| `autopilot` | `{ mainFix, flaky, mainGraceMinutes, mainRerun }`: fix a red default branch with a fixer agent, and re-run then stabilize flaky checks. Both default on; the grace period defaults to 10 minutes. `mainRerun` (default on) re-runs a red default branch's failed required jobs once before it counts as red. |
| `autoDispatch` | `{ enabled, excludeLabels, milestones }`: when a host has idle agent slots and nothing ready in its queue, queue the best ready issues itself (the ones `next.sh` would offer: unclaimed, unassigned, no open blockers or sub-issues), `next:N` first, then milestone, priority and age. `excludeLabels` keeps issues out, such as a paused module; `milestones` limits it to milestones whose title starts with one of these. Looks at most every 5 minutes. Off unless `enabled` is true. |
| `reviewEveryPr` | `false` reviews only the PRs this orchestrator's own agents opened. Default: every open PR (see [Reviews on every PR](#reviews-on-every-pr)). |
| `reviewParallel` | PRs from elsewhere one host reviews at once (default 2, at most 4). |
| `autoMerge` | `{ enabled, protect, allow, queue }`: merge PRs that meet every safeguard without you, except those touching protected paths (built in, plus `protect` globs). `allow` names built-in globs, written exactly as in `DEFAULT_PROTECT`, that this repo lets the orchestrator merge; it can't release a `protect` glob. Off unless `enabled` is true. |
| `budget` | The loop railguard's limits: `maxRunsPerIssue` (default 30 Claude runs per issue until you reply), `maxReviewsPerCommit` (default 2 review rounds of the same commit) and `maxRunsPerHour` (default 60 runs per host). |
| `start` | Command run in the main checkout to claim issue `{n}` and create its worktree (default: the repo's `scripts/agent/start.sh`, or Mission Control's template if the repo has none). It must print `MC_DIR=<worktree>`, `MC_BRANCH=<branch>` and optionally `MC_AGENT=<name>` lines (or a `Ready: #<n> in <dir> on <branch>, as agent <name>` line). Start from [`templates/agent/start.sh`](../templates/agent/start.sh). |
| `claudeArgs` | Arguments for every author run. The agents run unattended, so allow the commands they need (tests, git, gh) here or in `.claude/settings.json`; anything not allowed is refused. |
| `maxFixRounds` | Review/CI fix rounds before the issue goes to you (default 2). A finish without a PR uses a round for one nudge. |
| `stallMinutes` | No agent output for this long marks it stalled (default 30). |
| `hungMinutes` | No agent output for this long stops its session as hung (default 60, `0` = never). Only a process that is still that same Claude run is stopped: its command and start time are checked, as the system may have given its number to another program. A run with a PR goes on to review and CI fixes; one without gets its one nudge. |
| `reviewers.<kind>.sources` | What each reviewer treats as the source of truth. |
| `reviewers.<kind>.skills` | Skills that reviewer must run, e.g. `["code-review", "security-review"]` for `code`. See [Required skills](#required-skills). |
| `decisionsFile` | Where your decisions live (default `docs/product/decisions.md`, created on first use). Every agent and reviewer reads it, and new decisions are appended to it by PR. |
| `autoProceed` | `{ "minutes": 30 }` lets an agent go ahead with its own recommendation when an `agent-question:` has had no answer for that long. The orchestrator posts an `agent-proceed:` note, which you can override by replying. Questions whose issue title or text mention a protected topic (payments, checkout, PCI, refunds, money, pricing, billing, design changes, production, staging, security, secrets, deletes, migrations), or whose issue has a protected label (`type:design`, `module:payments`, `module:checkout`, `module:billing`), always wait. Add your own topics with `protectAlso`; replace the lists with `protect` and `protectLabels`. A question about changing the issue's scope, or about access, always waits too, whatever these lists say (`shared/question.ts`). Off when unset. |
| `slack` | Tells issue owners in Slack what waits for them, and takes their answers there. Optional: see [SLACK.md](SLACK.md). |
| `graphTrial`, `graphTrialEnv` | For a repo whose agents can query a code graph through `scripts/agent/graph.sh`: with `graphTrial: true`, half the issues run without it, to measure what it saves. Those runs get the environment variable named by `graphTrialEnv` (default `MC_CODE_GRAPH`) set to `off`. |
| `uiPaths` | More globs whose files count as screens for the UI reviewer, e.g. `["storefront/**"]`. |
| `reviewPorts` | Port variables for reviews of PRs no agent here wrote, name to base port, written to the review worktree's `.worktree.env` (default `POSTGRES_PORT`, `REDIS_PORT`, `API_PORT`, `WEB_PORT`). |
| `recordDecisions` | `false` stops the decision scribe: your comments are no longer turned into `D-###` rows or a "Record decisions" PR. Agents still get your comments and the existing file in their context pack. Default `true`. |

**Per issue.** An issue can use its own model and effort level with the labels `mc:model:<id>` (for example `mc:model:claude-sonnet-5-5`) and `mc:effort:<level>`. Send to Claude has a Model and an Effort picker that add them. They beat the repo's `model` and `effort`, and the model or effort set in `claudeArgs`, for that issue's author runs and its reviewers. A reviewer's own `claudeArgs` still wins for that reviewer. The orchestrator reads them when the agent starts, so changing a label later doesn't affect a running agent.

The Mission Control server's token also needs **Issues: read and write** (fine-grained PAT) so Send to Claude can add the label and comment.

## 2. Run the orchestrator on your agent host

Requirements: Node 20+, `gh` signed in (`gh auth login`), Claude Code on your `PATH`, and a checkout of the repository.
On GitLab, sign in with `glab auth login` and pass `--repo gitlab:group/project` (or leave `--repo` out and let the
checkout's origin remote decide); [GITLAB.md](GITLAB.md) lists what differs.

```bash
git clone https://github.com/pestack26-dev/agents-dashboard ~/agents-dashboard && cd ~/agents-dashboard && npm install
npm run orchestrator -- --repo your-org/your-repo --checkout ~/code/your-repo
```

Options: `--issues all|mine|<login>,…` (whose issues this host works on, overriding `agents.issueScope`), `--interval 60` (seconds between checks), `--max-interval 300` (while nothing changes, checks slow down, doubling up to this; any change, or an agent or reviewer finishing, brings them back to `--interval`), `--once` (one check, then exit), `--host <name>` (this host's name in Mission Control; default the machine name) `--max-parallel <n>` (this host's agent slots, overriding `maxParallel`) and `--queue <name>` (this host takes only its own issues; see "A queue for one host" below). `--all-reviews` makes this host run all three reviewers on every new commit, as `"fewerReviews": false` does for every host; use it when a pass must be on the exact commit that merges. `--merge-label` (GitHub only; needs `--all-reviews`) puts `mc:merge` on this host's own PRs for a merge queue that reads that label, such as Mergify: all three reviews ran and passed on the latest commit, CI is green, and there is no conflict, `mc:hold`, open question or migration in it. It is added once per commit, so taking it off keeps it off, and it comes off by itself when the agent works on the PR again. A PR the queue took out (`dequeued`) is left to a person. With this flag the host doesn't use `autoMerge`. It keeps its state and every agent and reviewer log in `~/.mission-control/<owner>__<repo>/`, so you can stop and restart it at any time: running agents keep going and are picked up again. Only one orchestrator runs per repo on a host: a new one stops the older one (its pid is in `orchestrator.pid` there), so a restart that leaves the old process behind can't double the work.

To run the agents on another Claude account of this machine, set its config folder on the start command: `CLAUDE_CONFIG_DIR=~/.claude-work npm run orchestrator -- …`. A shell alias for `claude` has no effect, because the orchestrator starts the `claude` program itself. Run `claude` with that setting in the checkout once first, to sign in and accept the trust prompt.

To keep it running in the background, use `tmux`, or a launchd agent (`~/Library/LaunchAgents/mission-control.plist` on macOS running the same command with `KeepAlive`).

### More hosts: one pool

**Holding new starts.** Comment `hold` (or `pause`) on a host's heartbeat issue and that host starts no agents on queued issues until someone comments `resume` there. Queued issues stay queued. Work already under way carries on: fixes, reviews, branch syncs, merges and the main fixer. The heartbeat shows **Starts on hold** while it lasts, and the hold survives restarts. Each host has its own hold, so comment on every host's heartbeat issue.

**Restarting a host remotely.** A host run by a supervisor (a systemd system service, as on a cloud agent host, found from `INVOCATION_ID` or the process's cgroup, or pass `--self-update`) restarts itself in two cases. First, when you comment `restart` on its heartbeat issue, or press **Restart** next to the host in Mission Control's Orchestrator card, which posts that comment. Second, by itself when a merge to this repository's `main` changes `orchestrator/`, `shared/` or the package files, once per commit. To decide yourself which version runs, start the host with `--pin <file>`: a file in the repository the agents work on whose first line is a full commit SHA of this repository. The host then restarts when that file changes on the default branch, not when this repository does; its supervisor's start script must check that commit out. It exits, and the supervisor updates both checkouts and starts it again. Running agents and reviewers carry on (`KillMode=process`). A host without a supervisor (a laptop in a terminal) answers the comment saying it must be restarted by hand.

To run more agents than one machine can hold, run the same orchestrator on another host (for example 3 agents on a laptop and 3 on a cloud VM). Don't give the hosts different queues: they share one.

- **A queue for one host.** Start a host with `--queue dana` and it takes only issues labelled `mc:queued:dana`, which no other host reads, and none from the shared `mc:queued` queue. To send it an issue, add that label by hand (with the `agent-request:` comment); Send to Claude and auto-dispatch keep using the shared queue. Such a host builds and reviews its own issues only: auto-dispatch, the main fixer, flaky-check issues, and syncing or reviewing other PRs stay with the other hosts. Runs it already had carry on. Use a name of lowercase letters, digits and dashes, at most 30 characters.
- **Who takes an issue.** Every other host reads the same `mc:queued` issues. Right before starting one, a host checks that it is still queued, then runs the repo's `start` command, whose claim decides (in the template start script, the oldest `agent-claim:` comment wins). A host that loses the claim leaves the issue alone; it doesn't mark it "needs you".
- **Each person's hosts run their own issues.** When several people share one repository, each with their own hosts, set `"issueScope": "mine"` in the repo's `agents` block (or start a host with `--issues mine`). A host then starts agents only on queued issues its own GitHub account opened, read from `gh api user` at start, and its auto-dispatch only queues those. Everyone else's queued issues wait for their own hosts, so one person's issue never runs on another person's host or Claude plan. To hand an issue to someone else, add the label `mc:owner:<their login>`. A host signed in to `gh` as a shared bot account names its people instead: `--issues alice` or `--issues alice,bob`. Every host must run an orchestrator that knows `issueScope`; an older one still takes every issue. The heartbeat and the Orchestrator card show what each host works on. If no host is online for an issue's owner, it stays queued.
- **Each host owns its agents.** It watches, reviews and resumes only the agents it started, in its own worktrees, with its own `gh` and Claude sign-ins. PRs no agent wrote are reviewed by whichever host takes them first.
- **Heartbeats.** Each host keeps its own `mc:orchestrator` issue (titled with the host). Mission Control merges them: the agents of every host, the slots of the hosts that are online, and each host's state.
- **Decisions.** Any host's scribe adds to the one open `Record decisions from the maintainer's comments` PR. It looks the PR up on GitHub rather than trusting its own state, and never force-pushes over rows another host just pushed.

## 3. Send work

- **One issue:** click a backlog node. The Inspector checks its dependencies live. **Send to Claude** queues it, with an optional note for the agent and an optional **Model** and **Effort** for this issue alone (they add `mc:model:` and `mc:effort:` labels; **Repo default** adds none). An issue with its own setting says so in its agent box.
- **A batch:** shift-click nodes in the graph, or press **Add to batch** in the Inspector. The dock at the bottom shows the picked issues and free agent slots. **Send N to Claude** queues them all, on the repo's model and effort (add the labels by hand to change one).

An issue with open "blocked by" issues is queued but held until every blocker is closed. An issue with open sub-issues is refused: send its sub-issues instead.

## What the orchestrator does on every check

1. **Dependency gate.** For each queued issue it reads GitHub's "blocked by" list and sub-issues. Blocked issues get `agent-state:blocked` and wait.
2. **Start.** While slots are free, it starts the oldest unblocked request: runs `start`, then a headless `claude -p` author agent in the new worktree, with your note from the request.
3. **Watch.** It notices agents that stall, crash, or stop without a PR. An agent that asked you something (an `agent-question:` comment) or had commands refused goes straight to **Needs you**, with its question or the refused commands quoted on the issue. Otherwise it gets one nudge, then goes to you with its last message posted on the issue. An issue that asks for no PR (a review or research task) is done when the agent releases it (`release.sh`, so nobody is assigned and `status:in-progress` is gone): the orchestrator frees the slot, says so on the issue and leaves it open for you to close. When a run finishes (PR merged, or released), the orchestrator also removes its worktree and docker compose stack, like `cleanup.sh`, so the start command's nine worktree slots don't fill up. After a merge, leftover uncommitted files go with it; a released, still-open issue keeps a worktree with uncommitted changes. If the start command reports that every worktree slot is taken, the issue stays queued (it is not marked **Needs you**), and the orchestrator removes worktrees of closed issues that no run owns before trying again. The PR being fixed gives the repair lock up if its agent stalls (no output for `stallMinutes`) or it needs you, so the PRs behind it move on. An issue labelled `next:N` (the "do next" list) starts before other queued issues and its PR is fixed at once, next to whichever PR holds the repair lock (it doesn't wait for that PR to merge, and doesn't take the lock). The default branch counts as red only when a check its rules require has failed; a deploy job that fails on a push does not hold the repair queue. It won't start agents in a checkout Claude Code doesn't trust yet; run `claude` there once and accept the trust prompt.
4. **Adversarial review.** For every new PR head commit it starts three reviewers, each a brand-new Claude session that has never seen the author's reasoning, with read-only tools:
   - **Product spec:** every acceptance criterion is implemented and tested; nothing contradicts the spec or a recorded decision; no unrequested scope.
   - **UI:** runs the app on the worktree's ports, screenshots touched screens at 375 and 1440 px in light and dark with Playwright, and compares them with the UI spec and the design prototype, plus basic accessibility.
   - **Code:** correctness, security, data, tests, and the repo's own engineering rules.

   Each posts its verdict on the PR and sets `review:<kind>:pass|fail`.
5. **Fix loop.** Blocking findings and failing CI checks go back to the author agent (same session, so it keeps its context) for up to `maxFixRounds` rounds. Each new push is reviewed again, by only the reviewers it needs: the code reviewer runs on every new commit; the spec reviewer runs again only after it failed (its pass stands); the UI reviewer does not run on a PR that changes no screen file (`.tsx`, `.css`, `.html`, `.svg` and the like, or anything under `web/`, `site/`, `ui/`, `frontend/`, `design/` or your `uiPaths`), and its pass stands while later commits change none of the PR's screen files. A verdict already given on a commit stands when a usage limit or a hung reviewer restarts that commit's reviews. A reviewer that did not run keeps its `review:<kind>:pass` label, and the host's log says why. Set `"fewerReviews": false` in the repo's `agents` config to run all three on every commit again, or start one host with `--all-reviews`.
   **Repair queue (one failing PR at a time, or `repairLanes` at once).** With `repairLanes` above 1, several PRs are fixed in parallel, but never two whose files overlap; beyond the lane count, a race between hosts is settled on the lowest issue numbers. `repairMaxMinutes` makes a PR that holds a lane while it is only in review give it back. A merge conflict on its own skips the queue and goes to its agent at once, because merging the base branch in is mechanical and waiting only lets it go stale. Failing reviews and red CI are not fixed all at once, because parallel fixes conflict with each other. A failing PR waits in `agent-state:repair-queued` ("Waiting its turn to be fixed") and only one agent, across all hosts, is woken to fix its PR. That PR carries the `mc:repairing` label, which is the lock the hosts share. It keeps the lock until the PR is merged or the issue goes to `needs-you`. Then the next PR is picked:
   - Nothing is fixed while the default branch's own checks fail, because every PR inherits that failure. The heartbeat says which checks are failing.
   - First come PRs that other open issues are blocked by. Then PRs whose changed files overlap least with the other open PRs. Then the oldest.
   - A conflict alone (main moved on) has the agent merge the base branch in. It doesn't use up a fix round.

   If a host goes offline while it holds the lock, remove `mc:repairing` from its issue by hand.

   **Pausing an issue.** Add `mc:paused` to an issue to stop work on it for a while (for example while a design is reviewed). Its run ends as soon as its agent stops, which frees the slot and its worktree. The branch and any PR stay; the PR is not merged on its own. To resume, remove the label and send the issue to Claude again. Tell a running agent to stop with a comment on the issue; it reads it on its next turn.

   **Keeping ready PRs mergeable.** When the base branch's rules require a PR to be up to date (GitHub reports it as behind) and the PR has passed every review with green CI, the orchestrator asks GitHub to merge the base branch into it (Update branch, a merge commit, never a rebase). That merge's first parent is the reviewed head, so the reviews carry over and no fresh reviewers start. The run stays `ready`, so its slot stays free while CI runs again, and once CI is green the issue gets one "ready to merge" comment. If the base branch moves again, it repeats. A PR with failing CI or a conflict goes to the repair queue instead. Pressing GitHub's "Update branch" with rebase rewrites the reviewed commits, so the PR is reviewed again. Open PRs that no agent run owns (your own, ones opened from other sessions, ones waiting for your merge) get the same merge when they are not drafts, are only behind, and are green on their current head, up to three per pass, while the base branch is green. Their CI runs again, and each is synced at most once per move of the base branch. If GitHub refuses a sync, it is tried again on the next pass. PRs and their checks are read over GitHub's REST API, not `gh pr list`/`gh pr checks`, whose GraphQL hourly limit a busy host can use up.

   **Hung reviewers.** A reviewer that writes nothing for 45 minutes is stopped, and the reviewers without a verdict start again on the same head, once. A second hang on that head counts as a crashed reviewer (a failed review), so one stuck review can't hold the repair queue. A run's process counts as alive only while its pid is still a `claude` process, so a pid reused after a restart doesn't look like a reviewer that never ends.

   **Autopilot: a red default branch.** When the default branch's checks have failed for 10 minutes (`autopilot.mainGraceMinutes`), one host opens a "`main` is red" issue labelled `mc:main-fix`, which is the lock the hosts share, and starts a fixer agent on a fresh branch `mc/fix-main-<sha>`. The fixer reads the failing logs, fixes the root cause (never by skipping or weakening a test) and opens a PR that closes the issue. A red fix PR goes back to the fixer for up to `maxFixRounds` rounds, then the issue asks you. You merge the fix PR. Once the default branch is green the issue closes. `autopilot.mainFix: false` turns this off.

   **Autopilot: flaky checks.** When a PR's reviews pass and the only failures are checks that pass on the default branch, the orchestrator re-runs the failed jobs once for that commit instead of waking the agent. If the re-run fails too, the agent fixes it as usual. If it goes green, the check flaked. When two PRs flake on the same check within a day, the orchestrator opens one issue to stabilize it, labelled `mc:flaky` and queued for an agent, at most once a week per check. `autopilot.flaky: false` turns off the issues (the single re-run stays).

   **Auto-merge (`autoMerge.enabled`, off by default).** The orchestrator merges a PR on its own only when every safeguard holds: the run is `ready`, so the three reviewers passed this exact commit (or it carried over through branch sync); every check is green; the branch is up to date and has no conflict; the default branch's own checks are green and finished; your latest comments are handled; neither the PR nor its issue has `mc:hold`; the PR isn't the decisions log; and it changes no protected path. Protected paths cover infrastructure, CI and deploy workflows, Dockerfiles, migrations, payment, billing, ledger and PCI code, and the product, design and engineering documents (`docs/product`, `docs/design`, `docs/engineering`, `CLAUDE.md`, `.claude`). A repo adds its own with `autoMerge.protect`, and can release built-in ones with `autoMerge.allow` (the exact built-in globs; `protect` still wins). Those PRs wait for you as before. It merges with a merge commit, one PR at a time: after a merge it waits for the default branch's checks before the next. With `autoMerge.queue` (your default branch's ruleset must require GitHub's merge queue, which needs Enterprise Cloud on a private repo, and CI must run on `merge_group`), it adds a ready PR to the queue instead, even when the PR is only behind or the default branch's checks are still running. The queue tests it on top of the latest base with the PRs queued alongside it and merges them together. If the default branch goes red right after one of its merges, it says so on that PR's issue, and the main fixer takes over. If the queue takes a PR out without merging it (its queue run failed on top of the PRs ahead of it, such as two migration heads), the PR goes straight to its agent with the failed jobs and the error lines of their log, outside the repair queue and without using a fix round. If the agent finds the failure unrelated and pushes nothing, the PR is queued again once; a second ejection of the same commit goes to you.

6. **Hand-off.** All three pass and CI is green: `agent-state:ready`, and the node glows green. Otherwise `agent-state:needs-you` with a comment saying why, and the node glows amber.
7. **Heartbeat.** It rewrites its host's open `mc:orchestrator` issue, which Mission Control shows as the Orchestrator card (online/offline, agents, queue, recent activity).

When the PR merges, the slot frees up and the next queued issue starts.

The orchestrator works one host and one issue at a time. Deciding what the whole pipeline should do next (which PRs to finish first, when to free a claim, which issue to start) is the supervisor's check-in: [SUPERVISOR.md](SUPERVISOR.md).

**Claude's usage limit.** If a run stops with "You've hit your … limit", the orchestrator doesn't count it as a failed review or a crashed agent. It pauses that host until the reset time in the message (or 15 minutes when there is none), starting nothing new. Then it reviews the PR head again and resumes the stopped agent in its own session. The decision scribe also backs off (10, then 20 minutes) after an answer it can't use, and skips those comments after 3 tries.

**Several Claude accounts.** A host can be given more than one Claude token. When the usage limit stops a run, the host marks that account as limited until its reset, moves to the next account and carries on at the next check: stopped reviews run again and the stopped agent is resumed in its own session. The host pauses only when every account is limited, until the first one resets. One account can be the **reserve**: it is used only while every other account is limited, and only up to 80% of its 5-hour and weekly limits, so the rest stays with its owner. At 80% the host stops the agent running on it and resumes it on another account or after the pause; reviewers already running on it finish.

Give the tokens as one per line, the reserve one written `reserve=<token>` (or as JSON: `{"tokens": ["…", "…"], "reserve": "…"}`), in one of three ways:

- `MC_CLAUDE_TOKENS`: the list itself.
- `MC_CLAUDE_TOKENS_SECRET_ID`: the name of an AWS Secrets Manager secret that holds the list. The orchestrator reads it once at start with the host's own AWS sign-in.
- A launcher that already puts the host's token secret or file in `CLAUDE_CODE_OAUTH_TOKEN` (an agent host's service, say): put the list in that secret or file, with a plan token on its first line. No launcher change is needed.

Restart the orchestrator after changing the list. Tokens are never written to logs, notes or the heartbeat: accounts are named by their place in the list ("account 2 of 3"), and a run's log name says which one it used (`…-acct2-….log`). With no list, or one token, nothing changes.

**Loop railguard.** Every Claude run the orchestrator starts counts against a budget (`agents.budget`). An issue that uses up its runs, or a commit that has been reviewed twice without a new push, stops: the issue gets `agent-state:needs-you` with a comment saying which limit it hit, and nothing more runs on it until you reply there by hand. That reply resets its budget. A host that starts more than `maxRunsPerHour` runs in an hour pauses until the hour has passed. Only runs that started count: a start that loses its claim to another host, or finds no worktree slot, costs nothing. The orchestrator's own comments carry a hidden `<!-- mc -->` marker, so they are never read as your replies.

## Reviews on every PR

Every open PR gets the same three independent reviewers, however it was made: by a project thread, someone's own Claude session, Dependabot or a person. The author's side is unchanged: findings are posted on the PR, and whoever wrote it fixes them.

- **The result is a commit status, `mission-control/reviews`,** on the PR's head: `pending`, `success` (all three passed this commit) or `failure`. PRs of the orchestrator's own agents get it too. A new push has no status until it is reviewed, so an old pass never covers new code. Make it a condition of your merge queue to refuse PRs without it.
- **When.** Once the head has stood still for 10 minutes, unless its CI is red or it conflicts with the base branch: that head will change anyway. PRs labelled `mc:merge` come first, then the oldest. As for agents' own PRs, a later push runs only the reviewers it needs.
- **Not reviewed:** drafts (a merge queue's test PRs are drafts), PRs labelled `mc:hold`, PRs of a paused issue, and PRs from forks, because the UI reviewer runs the PR's code on the host.
- **Merging the base branch in keeps the pass,** if the commit is exactly what git makes of the reviewed commit and the base branch. A merge with an edit or a conflict solved by hand is reviewed.
- **Disagreeing with a finding.** Answer it on the PR with `agent-reply:`, then add `mc:review`: the failed reviewers run again on the same commit and read the answer.
- **Several hosts.** The pending status names the host that took the commit, and the first one wins. A host refreshes it while it works; after two hours without a refresh another host may take over. A host whose Claude sign-in has expired gives the commit back at once and takes no more for an hour; that is never a failed review.
- **Budget.** These reviews use at most three quarters of `maxRunsPerHour`, so the host's own agents are never paused by them.
- **Token.** The host's GitHub token needs **Commit statuses: Read and write**. Without it the host's log says so and no PR from elsewhere is reviewed. Before a merge queue requires the status, check that it appears on open PRs.
- **What it doesn't prove.** Anyone who can push to the repository can also write a commit status, so this stops a PR from being merged unreviewed by mistake, not on purpose.

## Talking to an agent

Agents keep a worklog on their issue (`agent-log:` comments: the plan, each milestone, and a summary) and ask you things there (`agent-question:` comments with the options and a recommendation). Mission Control's Inspector shows the open question with a reply box and the worklog. Your reply is posted on the issue as a normal comment; within a minute the orchestrator resumes the same agent session with it, and the scribe records any decision in it. You can also reply on GitHub directly, or resume the session yourself with `claude --resume <session id>` in the issue's worktree.

## Whose comments count

A comment can be a decision, an answer or a command (`hold`, `restart`), and on a public repository anyone can comment. So the
orchestrator reads only comments by:

- people with **write access** to the repository (GitLab: Developer or more);
- the logins in `agents.trustedCommenters`;
- itself, and apps installed on the repository. An app's comment is never taken for a decision.

Everything else is left out: it resumes no agent, reaches no agent's context pack, is not recorded as a decision and can't command a
host. The host's log names each ignored comment. If a stranger's comment is useful, repeat it in your own.

It checks the exact permission once per person every 10 minutes. If the host's token may not ask for it, GitHub's own label for the
commenter decides instead: owner, member or collaborator.

`autoDispatch` follows the same rule: it queues an issue opened by someone without access only if it carries a `next:N` label, which
takes access to add. Issues you send yourself are built whoever opened them, so read a stranger's issue before you send it.

## Keeping fresh agents in context

Every author and reviewer is a brand-new Claude session, so everything it needs comes from the repository and GitHub:

- **Context pack.** Each prompt starts with the issue and its discussion, the parent issue, what each closed "blocked by" issue built (its merged PR and files), and the decisions that apply. When `decisions.md` grows large, only the rows that mention the issue's key, prefix or module are kept.
- **Review history.** From round 2, reviewers also see every earlier finding and the author's `agent-reply:` comments, so they check the fixes and judge disagreements instead of starting over.
- **Your comments are decisions.** Any comment you write by hand on the issue or PR (no `agent-` prefix, no orchestrator marker) is passed to the author on its next run. If the agent is waiting on you (needs-you or ready), your comment resumes it and forces a fresh review.
- **Decision log.** A separate scribe session reads your new comments, picks out the decisions, and appends them as `D-###` rows to `decisionsFile` on the rolling branch `mc/decisions`, with one PR titled "Record decisions from the maintainer's comments" that you merge. Until it merges, later agents still get those rows in their context pack. The source issue gets a comment naming the new IDs.

## Required skills

`reviewers.<kind>.skills` names the skills a reviewer must run on the PR's changes. Off unless you list some. It is checked twice:

1. **Before the reviewer starts**, the host asks Claude Code which skills it has (this uses no model). If one is missing, the issue
   goes to "needs you" with its name, and the review starts by itself once the skill is installed. A PR no agent here wrote is
   left to another host instead, and the host's log says why.
2. **After the reviewer passes the PR**, its log must show that each skill ran without an error. If not, that reviewer starts
   again once. After a second time the issue goes to "needs you". A failed review counts either way: its findings are real, and
   the fix is reviewed again. On a PR no agent here wrote, the second time counts as a failed review.

- **Names.** Use the name you would type after `/`. For a plugin's skill, `critique` matches it in any plugin and
  `design:critique` only in that one. Skills that only a person may start (`disable-model-invocation`) can't be required.
- **Where to install.** Every host needs them, for the account that runs the orchestrator. Prefer that account's own folder
  (`~/.claude/skills`) or a plugin to the repository's `.claude/skills`: a PR can change the repository's copy, and that copy
  would then review it.
- **Permissions.** The reviewer may run the listed skills. If a skill needs a command reviewers can't run, allow it in that
  reviewer's `claudeArgs`.
- **Cost.** Each skill adds work to every review, and `code-review` may start helpers of its own. Watch the usage card after
  you turn them on.

## Which machine builds an issue

Any host may start any queued issue, unless the issue has a label `mc:host:<name or tag>` or matches an `assign` rule. Then only
the host with that name, or the hosts with that tag, start it. Names and tags are compared without regard to case. Auto-dispatch
follows the same rule: a host queues only issues it may start itself.

- **Choosing.** With two or more known hosts, **Send to Claude** has a **Machine** list. To choose by hand, add the `mc:host:`
  label before `mc:queued`, or a host may take the issue in between.
- **No host online for it.** The issue stays queued, and Mission Control says what it waits for. With `assignFallbackMinutes`, any
  host may take it once its machines have been offline that long, counted from when it was sent if that was later. A machine
  that is online but busy never loses its issues this way.
- **Older hosts.** A host on an older version ignores the label and starts the issue anyway. The Machine list stays hidden until
  every online host reads the label, so update them all first. The repo's `assign` rules have the same limit, and nothing
  hides those.
- **Hosts with their own queue** (`--queue <name>`) take what that queue holds, whatever `mc:host:` says.

**Moving an issue that has started.** The agent's worktree and session are on its host, so moving means a fresh agent elsewhere:

1. Push what the agent has, if you want to keep it: ask for that in a comment on the issue. Then add `mc:paused` and wait until
   its run ends.
2. Comment `agent-release: <claimer>`, with the name from the issue's `agent-claim:` comment.
3. Remove `mc:paused`, `status:in-progress`, the assignee and the `agent:*` and `agent-state:*` labels.
4. Add the new `mc:host:` label, then send the issue again.

The new agent continues on the pushed branch if there is one. This needs Mission Control's own start script, or one that
understands `agent-release:` the same way. If you copied the template before it did, copy it again.

## Labels

| Label | Written by | Meaning |
|---|---|---|
| `mc:queued` | Mission Control | Waiting for the orchestrator |
| `mc:queued:<name>` | The maintainer | Waiting for the host started with `--queue <name>`; other hosts leave it alone |
| `mc:host:<name or tag>` | Mission Control (Send to Claude) or you | Only that host, or a host with that tag, may start the issue |
| `mc:model:<id>` | Mission Control (Send to Claude) or you | This issue's author and reviewers use that Claude model instead of the repo's `model`, such as `mc:model:claude-sonnet-5-5`. Read when its agent starts |
| `mc:effort:<level>` | Mission Control (Send to Claude) or you | This issue's author and reviewers use that effort level (`low` … `max`) instead of the repo's `effort`. Read when its agent starts |
| `agent:<name>` | the repo's start script | Which agent holds the issue |
| `agent-state:<state>` | orchestrator | `blocked`, `working`, `reviewing`, `fixing`, `repair-queued`, `stalled`, `needs-you`, `ready` |
| `mc:repairing` | orchestrator | The one failing PR (all hosts) whose agent may fix it now, until it is merged |
| `mc:paused` | you | Paused: its run ends once its agent stops, freeing the slot; branch and PR stay |
| `mc:main-fix` | orchestrator | The default branch is red and a fixer agent is on it (the lock across hosts) |
| `mc:flaky` | orchestrator | A CI check that keeps failing PRs at random, queued to be stabilized |
| `mc:hold` | you | The orchestrator never merges this PR on its own |
| `mc:review` | you (or an agent that answered a finding) | On a PR no agent here wrote: review the same commit again. Removed when the reviewers start |
| `review:<spec\|ui\|code>:<running\|pass\|fail>` | orchestrator | Latest verdict of each fresh reviewer |
| `mc:orchestrator` | orchestrator | One heartbeat issue per host (hidden from the graph) |
| `next:<1-5>` | you (or a backlog-grooming agent) | What to start next. Mission Control's Recommended card lists these first, in this order, then its own ranking |

Comment prefixes: agents start their comments with `agent-log:`, `agent-question:` or `agent-reply:`, and the orchestrator's comments carry a hidden `<!-- mc -->` marker. Everything else is read as yours.
