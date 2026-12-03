# Mission Control

**See your whole GitHub backlog in 3D, then hand issues to Claude Code agents that build them, get reviewed, and come back ready to merge.**

Every issue is a node, coloured by its status. Group the graph by status, module, milestone, assignee or priority and
the camera swings round while the nodes regroup. Pick backlog items, send them to Claude, and watch little robots work
on them: Mission Control queues the work, an orchestrator on your own machine runs the agents, three independent
reviewers check every pull request, and you decide what merges.

![Mission Control with a sample backlog: the orchestrator card, recommended issues and agents at work on the graph](docs/screenshot.png)

> Using an AI coding agent? Point it at [AGENT.md](AGENT.md) and it will set Mission Control up for you.

## Try it in a minute (no setup)

```bash
git clone https://github.com/pestack26-dev/agents-dashboard && cd agents-dashboard
npm install
npm run demo        # sample backlog, no GitHub token needed
```

Open http://localhost:5173. Demo mode serves a made-up shop backlog (Northwind Outfitters) with agents in every
state, so you can click around everything below. Nothing leaves your machine.

## What you can do

- **Read the backlog at a glance.** Status flow, test health, aging, completion per module, live activity (or the
  merge queue while PRs wait in it) and the latest merged PRs. Click any node to read its spec, links, PR and agent state. `I` lists every issue by title; `B` lists what's
  blocked.
- **Assign backlog items to agents.** Click an issue and press **Send to Claude**, or pick several (shift-click in the
  graph, **+** in the Recommended list, or **Add to batch**) and send them together from the dock, with an optional
  note for the agent. A single issue can also get its own Claude model and effort level.
- **Let the orchestrator do the rest.** It holds each issue until its "blocked by" issues are done, gives each agent
  its own git worktree and branch, watches it, and has three fresh reviewers (product spec, UI, code) review every
  PR. Findings and red CI go back to the agent for a fix, a few rounds at most.
- **Answer questions where you see them.** When an agent needs a decision it asks on the issue; the Inspector shows
  the question with a reply box. Your answer resumes the same agent session, and a scribe records the decision so
  later agents follow it.
- **Merge.** When the reviewers pass and CI is green the issue turns green ("ready"). You merge on GitHub (or turn on
  guarded auto-merge for app code).

## How assigning work to agents works

```
 You, in Mission Control              GitHub (the only thing in between)          Your agent host (laptop or VM)
 ──────────────────────────          ──────────────────────────────────          ───────────────────────────────
 Send to Claude ───────────────────▶ label mc:queued + a request comment ◀─────── orchestrator checks every minute
                                                                                   │ waits for blockers to close
                                                                                   │ start script: claim + worktree
                                     agent:<name>, agent-state:working ◀───────────┤ claude -p (the author agent)
                                     pull request "Closes #n" ◀────────────────────┤ the agent opens it
                                     review:spec|ui|code:pass|fail ◀───────────────┤ 3 fresh reviewers per commit
                                     agent-question: … ◀───────────────────────────┤ needs you? it asks and waits
 Inspector reply box ──────────────▶ your comment ──────────────────────────────────▶ resumes the agent
 Robots, rings, the Orchestrator ◀── heartbeat issue (mc:orchestrator) ◀───────────┘ agent-state:ready → you merge
 card and the celebration
```

- **Nothing reaches your machine from the internet.** Mission Control and the orchestrator only talk through GitHub
  labels and comments, so the web app can run anywhere and the agents run on hardware you control, with your own
  Claude Code sign-in.
- **On the graph:** a robot icon sits on every node an agent has. It welds while working, scans during review, waits
  dimmed in the queue, blinks amber when it needs you and turns green when it's ready. When an agent's issue is
  merged, its robot celebrates.
- **Recommended for Claude** (left pane) suggests what to send next: highest priority in the earliest milestone first,
  skipping anything still blocked.
- **Safety rails:** each issue and each commit has a run budget, the orchestrator never merges unless you turn on
  `autoMerge` (protected paths such as infrastructure, CI, migrations and payments always wait for you), and an agent
  only gets the shell commands you allow.

Full details: [docs/AGENTS.md](docs/AGENTS.md).

## Set it up for your repository

You need **Node.js 20+** and a GitHub repository with issues. Agents additionally need a machine with **git**, the
**GitHub CLI** and **Claude Code**.

### 1. Keys and sign-ins

| What | Where it goes | Needed for |
|---|---|---|
| **GitHub token** for the web app (fine-grained PAT, only your repos): *Issues* read **and write**, *Pull requests* read, *Metadata* read, plus organisation *Projects* read if you use a Projects board for status. Classic PAT alternative: `repo`, `read:project`. | `GITHUB_TOKEN` in `.env` (or your host's secret store). It stays on the server; the browser never sees it. | Reading the backlog; Send to Claude (label + comment) |
| **Site password** | `MC_PASSWORD` (and optionally `MC_USER`, default `mission`) in `.env` | Any deployment someone else could reach |
| **GitHub CLI sign-in** on the agent host: `gh auth login` | the agent host | The orchestrator and agents (labels, comments, PRs) |
| **Claude Code** on the agent host, signed in (`claude`, then `/login`, a Claude subscription or an `ANTHROPIC_API_KEY`) | the agent host | Running the agents and reviewers |

Never commit `.env`; it is git-ignored. Rotate any token you paste somewhere by mistake.

### 2. Run Mission Control on your repo

```bash
cp .env.example .env      # set GITHUB_TOKEN and MC_REPOS=your-org/your-repo
npm run dev               # API on :8787, web app on http://localhost:5173
```

Mission Control detects a config from your issues. For a better one, open **Connect repo → Detect**, adjust it, and
commit it to your repository as `.github/control-center.json` ([docs/CONFIG.md](docs/CONFIG.md)). Label conventions
that make the graph read well (modules, priorities, milestones, `Closes #n` in PRs) are in
[docs/MODELLING.md](docs/MODELLING.md).

### 3. Turn on agents

1. Add an `agents` block to your repo's `.github/control-center.json`:

   ```json
   "agents": {
     "dispatch": true,
     "ownerName": "Sam",
     "maxParallel": 3,
     "claudeArgs": ["--permission-mode", "acceptEdits", "--allowedTools",
                    "Bash(git:*)", "Bash(gh:*)", "Bash(npm:*)", "Bash(npx:*)"]
   }
   ```

   `ownerName` is how agents and the orchestrator's comments refer to you. Allow, in `claudeArgs` or your repo's
   `.claude/settings.json`, every command an agent needs to build and test your project: agents run unattended, so
   anything not allowed is refused.

2. The start script claims an issue and creates its worktree and branch. Mission Control uses
   [`templates/agent/start.sh`](templates/agent/start.sh) unless your repository has its own
   `scripts/agent/start.sh`; copy the template there (executable, committed) when you want to change it, for
   example to give each agent its own ports or `.env`.

3. Give agents something to check against (optional but worth it): a `CLAUDE.md` with your build and test commands,
   and product, design and engineering docs the reviewers can read (`reviewers` in [docs/AGENTS.md](docs/AGENTS.md)).

### 4. Start the orchestrator on your agent host

```bash
cd ~/code/your-repo && claude            # once: accept "trust this folder", then /exit
cd ~/agents-dashboard && npm install
npm run orchestrator -- --repo your-org/your-repo --checkout ~/code/your-repo
```

Keep it running (tmux, a launchd agent or a systemd service). Mission Control's Orchestrator card shows it online
within a minute. Then send an issue to Claude.

### 5. Deploy the web app (optional)

Run it anywhere Node runs:

```bash
npm run build && npm start      # serves the app and API on PORT (default 8787)
```

Set `GITHUB_TOKEN`, `MC_REPOS` and `MC_PASSWORD` in that environment. For AWS there is a ready-made path: a Lambda Web
Function, secrets from Secrets Manager (`MC_SECRET_ID`), and a GitHub Actions pipeline that deploys with OIDC and no
stored keys ([docs/CICD.md](docs/CICD.md)). `GET /healthz` answers without sign-in and reports the deployed commit.

## Scripts

| Command | |
|---|---|
| `npm run demo` | Sample backlog, no token needed |
| `npm run dev` | API + Vite dev server with hot reload |
| `npm run orchestrator -- --repo owner/name --checkout path` | Run agents for a repository ([docs/AGENTS.md](docs/AGENTS.md)) |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | TypeScript, app and server |
| `npm run build` / `npm start` | Production build, then serve it from one Node process |
| `npm run deploy:aws` | Package and deploy to an AWS Lambda Web Function (`MC_FUNCTION_NAME`, `AWS_REGION`) |

## Keyboard

`/` search · `I` all issues · `B` blocked issues · `1`–`9` switch perspective · `[` `]` collapse side panels ·
`Esc` close / deselect

## How it is built

```
GitHub GraphQL/REST ──▶ server/ (Hono) ──▶ shared/adapter.ts ──▶ Graph ──▶ src/ (React + React Three Fiber)
.github/control-center.json ──▶ RepoConfig ┘
orchestrator/ (Node, on your agent host) ◀──▶ GitHub labels and comments ◀──▶ server/ (Send to Claude, heartbeats)
```

| Path | What it is |
|---|---|
| `shared/` | The repo-agnostic data model, the adapter (issues + config → graph), and the agent protocol (labels, heartbeats) |
| `server/` | The API: repositories, readiness checks, Send to Claude, agent threads, orchestrator status; `server/demo.ts` is demo mode |
| `src/` | The web app: 3D graph, panels, Inspector, issue finder, agent robots |
| `orchestrator/` | Starts, watches, reviews, repairs and hands off agent work |
| `templates/agent/` | Start script to copy into your repository |
| `demo/` | The sample backlog behind `npm run demo` |
| `docs/` | [Agents](docs/AGENTS.md) · [Config](docs/CONFIG.md) · [Modelling issues](docs/MODELLING.md) · [CI/CD](docs/CICD.md) |

## License

MIT, see [LICENSE](LICENSE).

## Contributing

Issues and pull requests are welcome. Run `npm run typecheck && npm test && npm run build` before opening a PR, and
try your change in `npm run demo`.
