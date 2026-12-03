# AGENT.md: set up Mission Control for a user

You are an AI coding agent. The user wants Mission Control running on their GitHub repository, and probably wants to
hand backlog issues to Claude Code agents. Follow these steps in order. Do the work yourself where you can; stop and
ask the user only where a step says so.

**Only here to talk to an orchestrator that is already running?** (For example: "read this AGENT.md and help me chat
with the orchestrator for my web-desktop repo".) Skip the setup and go straight to
[8. Chat with the orchestrator](#8-chat-with-the-orchestrator).

## Rules for you

- **Secrets.** Never print, log, commit or paste tokens or passwords. Ask the user to put them into files or
  secret stores themselves when you can't avoid handling them, and never echo them back. `.env` is git-ignored; keep it
  that way. Do not add secrets to command lines that end up in shell history when a file will do.
- **Ask before** anything that is hard to undo or affects other people: creating tokens, changing repository
  settings, labels or branch rules, pushing commits to the user's repository, deploying, or creating cloud
  resources. Say exactly what you will do and wait for a yes.
- **Verify every step** with the check given, and report what you did, what you checked, and what is left.
- Read [README.md](README.md) for the overview and [docs/AGENTS.md](docs/AGENTS.md) for every agent setting.

## 0. Gather what you need

Ask the user for:

1. The repository, as `owner/name`, and where its local checkout is (or where to clone it).
2. Whether they want **agents** (Send to Claude) or only the dashboard.
3. Where agents will run (this machine, or another machine or VM you can reach).
4. Optionally, the name agents should use for them (`ownerName`, default "the maintainer").

Check prerequisites here and report anything missing:

```bash
node -v        # must be 20 or newer
git --version
gh --version && gh auth status          # needed for agents
claude --version                         # needed for agents
```

## 1. Install and try the demo

```bash
npm install
npm test
npm run demo          # leave it running; open http://localhost:5173
```

Check: `curl -s localhost:8787/api/repos` returns `"demo":true`. Tell the user the demo is up; stop it (Ctrl-C)
before the next step.

## 2. GitHub token for the web app (the user does this)

Ask the user to create a **fine-grained personal access token** at GitHub → Settings → Developer settings →
Personal access tokens → Fine-grained tokens:

- Resource owner: the organisation or user that owns the repository. Repository access: only the repositories
  they will connect.
- Repository permissions: **Issues: Read and write**, **Pull requests: Read-only**, **Metadata: Read-only**.
- If they use a GitHub Projects board for status: organisation permission **Projects: Read-only**.
- If the organisation requires approval for fine-grained tokens, an organisation owner must approve it.

Then have them create `.env` from the example and paste the token in themselves:

```bash
cp .env.example .env     # the user sets GITHUB_TOKEN=… and MC_REPOS=owner/name in this file
```

Check without printing the token:

```bash
set -a; . ./.env; set +a
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $GITHUB_TOKEN" "https://api.github.com/repos/$MC_REPOS"
```

`200` means the token can read the repository; `404` means it can't see it (wrong owner, not selected, or awaiting
approval).

## 3. Run Mission Control on the repository

```bash
npm run dev
```

Check: `curl -s localhost:8787/api/repos` lists the repository and `curl -s localhost:8787/api/repos/OWNER/NAME`
returns JSON with `issues`. Ask the user to open http://localhost:5173.

Then create a config for the repository:

1. Get a suggested config: `curl -s localhost:8787/api/detect/OWNER/NAME` (or the **Connect repo → Detect** button).
2. Adjust it with the user ([docs/CONFIG.md](docs/CONFIG.md)): statuses, the module label prefix as `primary`,
   priorities, milestones.
3. With the user's OK, commit it to their repository as `.github/control-center.json`. (Or keep it local in this
   app as `configs/OWNER__NAME.json`.)

If the dashboard is all they want, you're done: report and stop here (deployment is step 7).

## 4. Turn on agents in the repository

Add an `agents` block to `.github/control-center.json` in the user's repository:

```json
"agents": {
  "dispatch": true,
  "ownerName": "<the user's name, or leave this line out>",
  "maxParallel": 2,
  "start": "scripts/agent/start.sh {n}",
  "claudeArgs": ["--permission-mode", "acceptEdits", "--allowedTools", "Bash(git:*)", "Bash(gh:*)"]
}
```

- Add to `--allowedTools` every command an agent needs to install, build, lint and test **this** repository (look at
  its package scripts, Makefile or CI workflow, e.g. `Bash(npm:*)`, `Bash(pnpm:*)`, `Bash(make:*)`, `Bash(pytest:*)`).
  Unattended agents can't ask for permission; anything not allowed is refused.
- Copy the start script into the user's repository and make it executable:

  ```bash
  mkdir -p <checkout>/scripts/agent
  cp templates/agent/start.sh <checkout>/scripts/agent/start.sh
  chmod +x <checkout>/scripts/agent/start.sh
  ```

- If the repository has no `CLAUDE.md` (or `AGENTS.md`), offer to write a short one: how to install, build, test and
  lint, and the project's conventions. Agents and reviewers read it.
- Optionally configure `reviewers` with the documents each reviewer should treat as the truth
  ([docs/AGENTS.md](docs/AGENTS.md)).

Commit these files on a branch and open a PR in the user's repository, or push to the default branch, **only with
the user's OK**. The orchestrator reads the config from the default branch, so it must be merged before agents start.

Check: after the merge, Mission Control (restart `npm run dev`) shows **Send to Claude** in the Inspector for a
backlog issue.

## 5. Prepare the agent host

On the machine where agents will run:

1. `gh auth login` (the user signs in; agents act with this account). Check: `gh auth status`.
2. Claude Code installed and signed in (`claude`, then `/login`; a Claude subscription or `ANTHROPIC_API_KEY`). Check:
   `claude -p "say ok"` prints a reply.
3. A checkout of the user's repository on its default branch, with its dependencies installed and its tests passing.
4. Trust the checkout once, interactively: `cd <checkout> && claude`, accept "trust this folder", then `/exit`.
   Without this, unattended agents have every command refused.
5. This repository (https://github.com/pestack26-dev/agents-dashboard) cloned and installed (`npm install`).

## 6. Start the orchestrator

```bash
npm run orchestrator -- --repo OWNER/NAME --checkout <checkout>
```

Check: within a minute the repository gets an issue labelled `mc:orchestrator` (the heartbeat), and Mission Control's
Orchestrator card says **online**. Keep it running with tmux, a launchd agent (macOS) or a systemd service (Linux);
offer to set one up.

First run: suggest the user sends one small, well-specified backlog issue with **Send to Claude**, then watch:
`mc:queued` → `agent:<name>` + `agent-state:working` → a PR → reviews → **ready**. Logs are in
`~/.mission-control/OWNER__NAME/logs/`. If the agent reports refused commands, add them to `claudeArgs`.

## 7. Deploy the web app (optional, ask first)

- Anywhere Node runs: `npm run build && npm start`, with `GITHUB_TOKEN`, `MC_REPOS` and **`MC_PASSWORD`** set in that
  environment. Never expose it without a password.
- AWS: follow [docs/CICD.md](docs/CICD.md) (Lambda Web Function, Secrets Manager, GitHub Actions with OIDC). This
  creates cloud resources and an IAM role: confirm each step with the user.

## 8. Chat with the orchestrator

Any engineer can talk to a running orchestrator through their own Claude, from their own machine. There is no direct
connection: the orchestrator only reads GitHub, every 1 to 5 minutes. So you, the AI agent, act as the chat: you read
its state from GitHub, answer the user's questions from it, and turn their requests into the labels and comments it
acts on. You need `gh` signed in with write access to the repository (`gh auth status`); nothing else from this repo.

**Start a chat session.**

1. Ask for the repository (`OWNER/NAME`) if the user didn't name one. If they gave only a name such as "web-desktop",
   find it with `gh repo list --limit 200 | grep web-desktop` and confirm the match with them.
2. Read the heartbeat (step below) and open with a short status: is it online, agents busy of slots, how many are
   queued, and anything that needs the user. Then ask what they want to do.
3. Keep going in a loop: answer each question from a fresh read, carry out each request, and say what you posted.

**Rules for the chat.**

- Reading is always fine. **Writing posts to GitHub as the user**, where teammates and the orchestrator see it. When
  the user asked for the exact action ("send #12", "hold"), do it and report it. When you are interpreting ("focus on
  checkout"), say the exact labels and comments you will post and wait for a yes.
- Never start a comment with `agent-` (`agent-question:`, `agent-log:` …) and never include `<!-- mc -->`: those
  mark the agents' and the orchestrator's own comments, and the orchestrator ignores or misreads them.
- Changes take effect at the orchestrator's next check. Tell the user that, and re-read the heartbeat after a minute
  or two when they want to see the result.
- If the heartbeat is older than about 5 minutes, the host is offline: requests queue up on GitHub until it is back.
  Say so; don't promise anything starts.

**Read the state: the heartbeat.** One open issue per host, labelled `mc:orchestrator`. Its body holds the status as
JSON inside an HTML comment:

```bash
gh issue list -R OWNER/NAME --label mc:orchestrator --state open --json number,title,body \
  --jq '.[] | {issue: .number, title, status: (.body | capture("<!-- mc-status (?<s>\\{.*\\}) -->"; "s").s | fromjson)}'
```

`status` has `host`, `at` (last check), `maxParallel` (slots), `startsOnHold`, `agents` (each with `issue`, `name`,
`state`, `round`, `pr`, `since`, `note`), `queue` (each with `issue` and `waitingOn`: open blockers) and `log` (recent
activity, newest first). Agent states: `starting`, `working`, `reviewing`, `fixing`, `repair-queued`, `blocked`, and
the three that need the user: `needs-you` (a question or a stop; `note` says why), `stalled`, and `ready` (reviews
passed, the PR waits for a merge). For more on one issue, read it: `gh issue view N -R OWNER/NAME --comments`.

**Do things.** Every action is a label or a comment:

| The user wants to | Do this |
|---|---|
| Know what's going on, what's queued, who needs them | Read the heartbeat; for "needs me", list agents in `needs-you`, `stalled` and `ready` with their `note` and PR |
| Hand an issue to an agent ("send #12") | Check it is open, unassigned and has no `agent:` label. Then `gh issue edit 12 -R OWNER/NAME --add-label mc:queued` and `gh issue comment 12 -R OWNER/NAME --body "agent-request: chat (queued <ISO time>)"`, adding the user's note, if any, as a `**Note for the agent:**` line followed by the note quoted with `> `. Open blockers make it wait on its own; an issue with open sub-issues is refused, so send those instead. |
| Answer an agent's question | Find the latest `agent-question:` comment on the issue, show it to the user, and post their answer as a plain comment on that issue. The agent resumes with it and the orchestrator records it as a decision. |
| Tell a running agent something ("use the existing API", "stop") | A plain comment on its issue; the agent reads it on its next turn |
| Prioritize: start this next | `gh issue edit N -R OWNER/NAME --add-label next:1` (`next:1` … `next:5`, lowest starts first, ahead of other queued issues; it also gets its PR fixed sooner). If the label doesn't exist yet, ask before `gh label create next:1 -R OWNER/NAME --force`. Queue the issue too if it isn't. To move others down, change their `next:` labels. |
| Deprioritize | Remove its `next:N` label. To take it out of the queue entirely, remove `mc:queued`. |
| Use another model or effort for one issue ("run #12 on Sonnet", "max effort for #12") | Before its agent starts: `gh issue edit 12 -R OWNER/NAME --add-label mc:model:claude-sonnet-5-5` and/or `--add-label mc:effort:max` (`low`, `medium`, `high`, `xhigh`, `max`). Remove any older `mc:model:` / `mc:effort:` label first. It applies to that issue's author and reviewers. A running agent keeps what it started with. |
| Stop work on one issue | If it is only queued, remove `mc:queued`. If an agent has it, comment on the issue asking the agent to stop; it reads that on its next turn. |
| Stop or resume all new starts | Comment `hold` (or `resume`) on each host's heartbeat issue. Work already under way carries on. The host replies there. |
| Restart a host (update it to the latest orchestrator) | Comment `restart` on that host's heartbeat issue. It only works when `restartable` is true in its status (a supervisor starts it again); otherwise tell the user to restart it in its terminal. |
| Keep a PR from being merged automatically | Add `mc:hold` to the PR |
| Merge a `ready` PR | Only when the user asks for that PR: `gh pr merge N -R OWNER/NAME --merge` |

Changing agent settings for the whole repo (slots, model, effort, auto-merge) means editing `.github/control-center.json` on the default
branch (see [docs/AGENTS.md](docs/AGENTS.md)): propose the change as a PR and ask before pushing.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Repository not found, or the token cannot see it" | Token's resource owner, selected repositories, permissions, or pending approval (step 2) |
| No **Send to Claude** button | `agents.dispatch` is not `true` on the default branch's `.github/control-center.json` |
| Send to Claude fails with 403 | Token lacks **Issues: Read and write** |
| Orchestrator card says "not started" | Orchestrator not running, or `gh` not signed in on the host |
| Agent stops with refused commands | Trust the checkout (step 5.4) and add the commands to `claudeArgs` |
| "couldn't read the worktree from the start command's output" | The start script must print `MC_DIR=` and `MC_BRANCH=` lines |
| Issue stays queued | Its "blocked by" issues are still open, all slots are busy, or every worktree slot is taken |
