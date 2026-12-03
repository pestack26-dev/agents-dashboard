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
    "code": { "sources": ["CLAUDE.md", ".claude/rules/*.md", "docs/engineering/*.md"] }
  }
}
```

| Setting | Meaning |
|---|---|
| `dispatch` | Shows **Send to Claude** in Mission Control. |
| `maxParallel` | Agents that run at once on each orchestrator host (default 3; a host can override it with `--max-parallel`). Each agent has its own worktree, dev server and Docker stack, so memory, your Claude plan's limits and CI capacity set the real ceiling. |
| `maxWorktrees` | Most runs on one host at once, including ones waiting for review, the repair queue or you (default 9, the template start script's limit). Each run keeps its worktree until its PR merges, so no new agent starts past this, instead of the start command failing. |
| `effort` | Claude Code effort level for every author, reviewer and decision-scribe run: `low`, `medium`, `high`, `xhigh` or `max` (default `high`). Passed as `--effort`, unless `claudeArgs` (or a reviewer's own `claudeArgs`) already sets one. One issue can override it with an `mc:effort:` label. |
| `model` | Claude model for every author, reviewer and decision-scribe run, such as `claude-opus-5-5`. Passed as `--model`, unless `claudeArgs` (or a reviewer's own `claudeArgs`) already sets one. Default: Claude Code's own default model. One issue can override it with an `mc:model:` label. |
| `autopilot` | `{ mainFix, flaky, mainGraceMinutes }`: fix a red default branch with a fixer agent, and re-run then stabilize flaky checks. Both default on; the grace period defaults to 10 minutes. |
| `autoMerge` | `{ enabled, protect, allow }`: merge PRs that meet every safeguard without you, except those touching protected paths (built in, plus `protect` globs). `allow` names built-in globs, written exactly as in `DEFAULT_PROTECT`, that this repo lets the orchestrator merge; it can't release a `protect` glob. Off unless `enabled` is true. |
| `budget` | The loop railguard's limits: `maxRunsPerIssue` (default 30 Claude runs per issue until you reply), `maxReviewsPerCommit` (default 2 review rounds of the same commit) and `maxRunsPerHour` (default 60 runs per host). |
| `start` | Command run in the main checkout to claim issue `{n}` and create its worktree (default: the repo's `scripts/agent/start.sh`, or Mission Control's template if the repo has none). It must print `MC_DIR=<worktree>`, `MC_BRANCH=<branch>` and optionally `MC_AGENT=<name>` lines (or a `Ready: #<n> in <dir> on <branch>, as agent <name>` line). Start from [`templates/agent/start.sh`](../templates/agent/start.sh). |
| `claudeArgs` | Arguments for every author run. The agents run unattended, so allow the commands they need (tests, git, gh) here or in `.claude/settings.json`; anything not allowed is refused. |
| `maxFixRounds` | Review/CI fix rounds before the issue goes to you (default 2). A finish without a PR uses a round for one nudge. |
| `stallMinutes` | No agent output for this long marks it stalled (default 30). |
| `reviewers.<kind>.sources` | What each reviewer treats as the source of truth. |
| `decisionsFile` | Where your decisions live (default `docs/product/decisions.md`, created on first use). Every agent and reviewer reads it, and new decisions are appended to it by PR. |

**Per issue.** An issue can use its own model and effort level with the labels `mc:model:<id>` (for example `mc:model:claude-sonnet-5-5`) and `mc:effort:<level>`. Send to Claude has a Model and an Effort picker that add them. They beat the repo's `model` and `effort`, and the model or effort set in `claudeArgs`, for that issue's author runs and its reviewers. A reviewer's own `claudeArgs` still wins for that reviewer. The orchestrator reads them when the agent starts, so changing a label later doesn't affect a running agent.

The Mission Control server's token also needs **Issues: read and write** (fine-grained PAT) so Send to Claude can add the label and comment.

## 2. Run the orchestrator on your agent host

Requirements: Node 20+, `gh` signed in (`gh auth login`), Claude Code on your `PATH`, and a checkout of the repository.

```bash
git clone https://github.com/pestack26-dev/agents-dashboard ~/agents-dashboard && cd ~/agents-dashboard && npm install
npm run orchestrator -- --repo your-org/your-repo --checkout ~/code/your-repo
```

Options: `--interval 60` (seconds between checks), `--max-interval 300` (while nothing changes, checks slow down, doubling up to this; any change, or an agent or reviewer finishing, brings them back to `--interval`), `--once` (one check, then exit), `--host <name>` (this host's name in Mission Control; default the machine name) and `--max-parallel <n>` (this host's agent slots, overriding `maxParallel`). It keeps its state and every agent and reviewer log in `~/.mission-control/<owner>__<repo>/`, so you can stop and restart it at any time: running agents keep going and are picked up again. Only one orchestrator runs per repo on a host: a new one stops the older one (its pid is in `orchestrator.pid` there), so a restart that leaves the old process behind can't double the work.

To keep it running in the background, use `tmux`, or a launchd agent (`~/Library/LaunchAgents/mission-control.plist` on macOS running the same command with `KeepAlive`).

### More hosts: one pool

**Holding new starts.** Comment `hold` (or `pause`) on a host's heartbeat issue and that host starts no agents on queued issues until someone comments `resume` there. Queued issues stay queued. Work already under way carries on: fixes, reviews, branch syncs, merges and the main fixer. The heartbeat shows **Starts on hold** while it lasts, and the hold survives restarts. Each host has its own hold, so comment on every host's heartbeat issue.

**Restarting a host remotely.** A host run by a supervisor (a systemd system service, as on a cloud agent host, found from `INVOCATION_ID` or the process's cgroup, or pass `--self-update`) restarts itself in two cases. First, when you comment `restart` on its heartbeat issue, or press **Restart** next to the host in Mission Control's Orchestrator card, which posts that comment. Second, by itself when a merge to this repository's `main` changes `orchestrator/`, `shared/` or the package files, once per commit. It exits, and the supervisor updates both checkouts and starts it again. Running agents and reviewers carry on (`KillMode=process`). A host without a supervisor (a laptop in a terminal) answers the comment saying it must be restarted by hand.

To run more agents than one machine can hold, run the same orchestrator on another host (for example 3 agents on a laptop and 3 on a cloud VM). Don't give the hosts different queues: they share one.

- **Who takes an issue.** Every host reads the same `mc:queued` issues. Right before starting one, a host checks that it is still queued, then runs the repo's `start` command, whose claim decides (in the template start script, the oldest `agent-claim:` comment wins). A host that loses the claim leaves the issue alone; it doesn't mark it "needs you".
- **Each host owns its agents.** It watches, reviews and resumes only the agents it started, in its own worktrees, with its own `gh` and Claude sign-ins.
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
5. **Fix loop.** Blocking findings and failing CI checks go back to the author agent (same session, so it keeps its context) for up to `maxFixRounds` rounds. Each new push is reviewed again by three new reviewers.
   **Repair queue (one failing PR at a time).** Failing reviews, red CI and merge conflicts are not fixed all at once, because parallel fixes conflict with each other. A failing PR waits in `agent-state:repair-queued` ("Waiting its turn to be fixed") and only one agent, across all hosts, is woken to fix its PR. That PR carries the `mc:repairing` label, which is the lock the hosts share. It keeps the lock until the PR is merged or the issue goes to `needs-you`. Then the next PR is picked:
   - Nothing is fixed while the default branch's own checks fail, because every PR inherits that failure. The heartbeat says which checks are failing.
   - First come PRs that other open issues are blocked by. Then PRs whose changed files overlap least with the other open PRs. Then the oldest.
   - A conflict alone (main moved on) has the agent merge the base branch in. It doesn't use up a fix round.

   If a host goes offline while it holds the lock, remove `mc:repairing` from its issue by hand.

   **Keeping ready PRs mergeable.** When the base branch's rules require a PR to be up to date (GitHub reports it as behind) and the PR has passed every review with green CI, the orchestrator asks GitHub to merge the base branch into it (Update branch, a merge commit, never a rebase). That merge's first parent is the reviewed head, so the reviews carry over and no fresh reviewers start. The run stays `ready`, so its slot stays free while CI runs again, and once CI is green the issue gets one "ready to merge" comment. If the base branch moves again, it repeats. A PR with failing CI or a conflict goes to the repair queue instead. Pressing GitHub's "Update branch" with rebase rewrites the reviewed commits, so the PR is reviewed again. Open PRs that no agent run owns (your own, ones opened from other sessions, ones waiting for your merge) get the same merge when they are not drafts, are only behind, and are green on their current head, up to three per pass, while the base branch is green. Their CI runs again, and each is synced at most once per move of the base branch. If GitHub refuses a sync, it is tried again on the next pass. PRs and their checks are read over GitHub's REST API, not `gh pr list`/`gh pr checks`, whose GraphQL hourly limit a busy host can use up.

   **Hung reviewers.** A reviewer that writes nothing for 45 minutes is stopped, and three fresh reviewers start on the same head, once. A second hang on that head counts as a crashed reviewer (a failed review), so one stuck review can't hold the repair queue. A run's process counts as alive only while its pid is still a `claude` process, so a pid reused after a restart doesn't look like a reviewer that never ends.

   **Autopilot: a red default branch.** When the default branch's checks have failed for 10 minutes (`autopilot.mainGraceMinutes`), one host opens a "`main` is red" issue labelled `mc:main-fix`, which is the lock the hosts share, and starts a fixer agent on a fresh branch `mc/fix-main-<sha>`. The fixer reads the failing logs, fixes the root cause (never by skipping or weakening a test) and opens a PR that closes the issue. A red fix PR goes back to the fixer for up to `maxFixRounds` rounds, then the issue asks you. You merge the fix PR. Once the default branch is green the issue closes. `autopilot.mainFix: false` turns this off.

   **Autopilot: flaky checks.** When a PR's reviews pass and the only failures are checks that pass on the default branch, the orchestrator re-runs the failed jobs once for that commit instead of waking the agent. If the re-run fails too, the agent fixes it as usual. If it goes green, the check flaked. When two PRs flake on the same check within a day, the orchestrator opens one issue to stabilize it, labelled `mc:flaky` and queued for an agent, at most once a week per check. `autopilot.flaky: false` turns off the issues (the single re-run stays).

   **Auto-merge (`autoMerge.enabled`, off by default).** The orchestrator merges a PR on its own only when every safeguard holds: the run is `ready`, so the three reviewers passed this exact commit (or it carried over through branch sync); every check is green; the branch is up to date and has no conflict; the default branch's own checks are green and finished; your latest comments are handled; neither the PR nor its issue has `mc:hold`; the PR isn't the decisions log; and it changes no protected path. Protected paths cover infrastructure, CI and deploy workflows, Dockerfiles, migrations, payment, billing, ledger and PCI code, and the product, design and engineering documents (`docs/product`, `docs/design`, `docs/engineering`, `CLAUDE.md`, `.claude`). A repo adds its own with `autoMerge.protect`, and can release built-in ones with `autoMerge.allow` (the exact built-in globs; `protect` still wins). Those PRs wait for you as before. It merges with a merge commit, one PR at a time: after a merge it waits for the default branch's checks before the next. If the default branch goes red right after one of its merges, it says so on that PR's issue, and the main fixer takes over.

6. **Hand-off.** All three pass and CI is green: `agent-state:ready`, and the node glows green. Otherwise `agent-state:needs-you` with a comment saying why, and the node glows amber.
7. **Heartbeat.** It rewrites its host's open `mc:orchestrator` issue, which Mission Control shows as the Orchestrator card (online/offline, agents, queue, recent activity).

When the PR merges, the slot frees up and the next queued issue starts.

**Claude's usage limit.** If a run stops with "You've hit your … limit", the orchestrator doesn't count it as a failed review or a crashed agent. It pauses that host until the reset time in the message (or 15 minutes when there is none), starting nothing new. Then it reviews the PR head again and resumes the stopped agent in its own session. The decision scribe also backs off (10, then 20 minutes) after an answer it can't use, and skips those comments after 3 tries.

**Loop railguard.** Every Claude run the orchestrator starts counts against a budget (`agents.budget`). An issue that uses up its runs, or a commit that has been reviewed twice without a new push, stops: the issue gets `agent-state:needs-you` with a comment saying which limit it hit, and nothing more runs on it until you reply there by hand. That reply resets its budget. A host that starts more than `maxRunsPerHour` runs in an hour pauses until the hour has passed. The orchestrator's own comments carry a hidden `<!-- mc -->` marker, so they are never read as your replies.

## Talking to an agent

Agents keep a worklog on their issue (`agent-log:` comments: the plan, each milestone, and a summary) and ask you things there (`agent-question:` comments with the options and a recommendation). Mission Control's Inspector shows the open question with a reply box and the worklog. Your reply is posted on the issue as a normal comment; within a minute the orchestrator resumes the same agent session with it, and the scribe records any decision in it. You can also reply on GitHub directly, or resume the session yourself with `claude --resume <session id>` in the issue's worktree.

## Keeping fresh agents in context

Every author and reviewer is a brand-new Claude session, so everything it needs comes from the repository and GitHub:

- **Context pack.** Each prompt starts with the issue and its discussion, the parent issue, what each closed "blocked by" issue built (its merged PR and files), and the decisions that apply. When `decisions.md` grows large, only the rows that mention the issue's key, prefix or module are kept.
- **Review history.** From round 2, reviewers also see every earlier finding and the author's `agent-reply:` comments, so they check the fixes and judge disagreements instead of starting over.
- **Your comments are decisions.** Any comment you write by hand on the issue or PR (no `agent-` prefix, no orchestrator marker) is passed to the author on its next run. If the agent is waiting on you (needs-you or ready), your comment resumes it and forces a fresh review.
- **Decision log.** A separate scribe session reads your new comments, picks out the decisions, and appends them as `D-###` rows to `decisionsFile` on the rolling branch `mc/decisions`, with one PR titled "Record decisions from the maintainer's comments" that you merge. Until it merges, later agents still get those rows in their context pack. The source issue gets a comment naming the new IDs.

## Labels

| Label | Written by | Meaning |
|---|---|---|
| `mc:queued` | Mission Control | Waiting for the orchestrator |
| `mc:model:<id>` | Mission Control (Send to Claude) or you | This issue's author and reviewers use that Claude model instead of the repo's `model`, such as `mc:model:claude-sonnet-5-5`. Read when its agent starts |
| `mc:effort:<level>` | Mission Control (Send to Claude) or you | This issue's author and reviewers use that effort level (`low` … `max`) instead of the repo's `effort`. Read when its agent starts |
| `agent:<name>` | the repo's start script | Which agent holds the issue |
| `agent-state:<state>` | orchestrator | `blocked`, `working`, `reviewing`, `fixing`, `repair-queued`, `stalled`, `needs-you`, `ready` |
| `mc:repairing` | orchestrator | The one failing PR (all hosts) whose agent may fix it now, until it is merged |
| `mc:main-fix` | orchestrator | The default branch is red and a fixer agent is on it (the lock across hosts) |
| `mc:flaky` | orchestrator | A CI check that keeps failing PRs at random, queued to be stabilized |
| `mc:hold` | you | The orchestrator never merges this PR on its own |
| `review:<spec\|ui\|code>:<running\|pass\|fail>` | orchestrator | Latest verdict of each fresh reviewer |
| `mc:orchestrator` | orchestrator | One heartbeat issue per host (hidden from the graph) |
| `next:<1-5>` | you (or a backlog-grooming agent) | What to start next. Mission Control's Recommended card lists these first, in this order, then its own ranking |

Comment prefixes: agents start their comments with `agent-log:`, `agent-question:` or `agent-reply:`, and the orchestrator's comments carry a hidden `<!-- mc -->` marker. Everything else is read as yours.
