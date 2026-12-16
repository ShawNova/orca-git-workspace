# Git Workspace for Orca

![Git Workspace: the repositories of an Orca workspace with their branches and status, beside the changes and commit graph of one](images/cover.png)

**One feature, many repositories.** A feature rarely lives in one repository: the web app, the API, the mobile client and the docs all move together. Git Workspace puts every repository of an Orca workspace into one panel, so you can see where the feature stands, commit and sync each part, and hand work to the agents Orca runs for you.

- **Built for multi-repository work.** One list shows the branch, changes and sync state of every repository. Changes, filtering, fetching and syncing work across all of them at once.
- **Built for Orca workspaces.** The panel follows the workspace you are in, lists the worktrees Orca creates for it, and opens files, terminals and workspaces in Orca.
- **Connected to Orca's agents.** See which agents are working, hand them a conflict or a review, start one in a new worktree workspace, and keep risky Git commands for yourself.

It keeps the workflow of VS Code's Source Control view, so there is little to relearn.

## Tour

### One feature, many repositories

![Eight repositories sharing a feature branch with their status, their changes listed together, and the commit graph of one of them](images/overview.png)

- **Repositories** lists every repository in the workspace folder with its branch, changed files, conflicts, and incoming and outgoing commits. A feature branch that spans five repositories reads as five rows.
- Click a repository to work on it; click it again to let go. Cmd/Ctrl-click shows several side by side, and **Changed** selects every repository with edits.
- With no repository selected, **Changes** lists all of them, folded, each with its count and its own commit box.
- **Commit graph** follows the selection and shows the branch beside its upstream, with branches, tags and merges.
- The sections fold and share the height like the views of an editor's side bar, and the panel remembers how you left them.

### Review and commit across repositories

![A fuzzy filter matching changed files in three repositories, a folder tree of staged and unstaged files, and a diff with hunk staging](images/changes.png)

- **One fuzzy filter for every repository.** Letters match in order and words in any order: `ats` finds `auth.ts`, `md docs` finds `docs/setup/install.md`. Repositories with a match unfold, the rest step aside, and the matched letters are marked.
- **List or folder tree**, with staging by file, by folder, by hunk or by selected lines.
- **Commit** appears when a repository has changes and needs a message. It commits what is staged; with nothing staged it offers to commit everything. On a clean branch it becomes **Sync Changes** or **Publish Branch** when there is something to push or pull.
- The repository menu adds Commit All, Commit (Signed Off), Commit & Push, Commit & Sync, Amend, Commit Empty, Undo Last Commit, Discard All Changes, stashes, file history and blame.

### Keep every repository in step

![The menu acting on all repositories, a pull by rebase for a diverged branch, and the worktrees of a repository](images/sync-worktrees.png)

- **Act on all repositories**: Fetch All, Fetch (Prune), Pull All, Push All and **Sync all**, each reporting its result per repository. Bulk sync only fast-forwards and pushes; it never rewrites or merges on its own.
- **A diverged branch** offers Pull (Rebase) and Pull (Merge). A conflict stops in the operation for you to resolve in Changes.
- **Force Push** asks first and uses `--force-with-lease` against the commit it just fetched.
- **Worktrees** lists the working trees of a repository, including the ones Orca creates outside the project folder. Click one to see its changes, add one for another branch, lock, remove or prune.
- **Auto Fetch** (off by default) keeps incoming counts current. **Clone** and **Initialize** add a repository to the folder.

### Made for Orca workspaces and agents

![A prompt handing conflicts to an agent, a worktree created as an Orca workspace with an agent, and the guardrail rules](images/agents.png)

- **Agent status.** The agents of the focused workspace are listed above the repositories; press one to show its terminal. A repository that is its own Orca workspace shows a dot when an agent there is working, needs you, or finished.
- **Hand a Git task to an agent.** Ask an agent to resolve conflicts or review changes. You pick the agent and can edit the prompt before it starts in the workspace that holds the repository.
- **Worktree, workspace and agent in one step.** For a repository that is an Orca project, New Worktree can create the worktree as an Orca workspace and start an agent there with a task.
- **Guardrails.** Before an agent in an Orca terminal runs a shell command, the plugin refuses `git push --force`, `git reset --hard` and `git clean --force` with a reason the agent sees. Refusing `git branch -D` and commits or pushes on protected branches is optional.
- **Live refresh.** The panel updates when you save a file in Orca, an agent finishes a tool call or changes status, or Orca creates or removes a workspace.
- **Commands and status bar.** The command palette fetches, pulls and syncs with the panel closed, and the status bar shows the active workspace's branch with its incoming and outgoing counts.

### Resolve conflicts three ways

![The merge editor with two conflicts, both sides above an editable result, beside the panel listing the conflicted file](images/merge-editor.png)

Opening a conflicted file shows each conflict with **Incoming** and **Current** side by side, and **Base** on request, above an editable **Result**. Tick a side, tick both, type the result by hand, or choose Neither. Changes that do not conflict are already merged. **Complete Merge** writes the result and stages it once no conflict is left. The repository menu continues or aborts the merge, rebase, cherry-pick or revert.

### Git in the editor

![A file in the Git view with changed lines marked and one change open with Stage and Revert, and the same file with blame](images/git-view.png)

Files open in Orca's editor gain a **Git** view beside **Source**. It marks every added, changed and deleted line against the Git index. Click a marker to see the previous lines, then **Stage** that change or **Revert** it. **Blame** shows who last changed each line. A file with conflict markers offers Accept Current, Accept Incoming and Accept Both in place, and opens the merge editor in the tab.

## Install

Requires Orca 1.4.300 or newer and Git 2.36 or newer on the Orca host.

- In Orca, open **Settings → Plugins → Add plugin → From a Git URL** and enter `https://github.com/ShawNova/orca-git-workspace/releases/tag/v1.0.0`.
- To run a local checkout, use **Add plugin → From a folder** and select the directory containing `orca-plugin.json`.

Review the access prompt and open **Git Workspace** from the right sidebar. The panel follows the active local Orca workspace. Use **Choose folder** to pin a folder that holds several repositories, or **Follow Orca workspace** to switch back.

## Access

Orca asks you to approve these when the plugin is added. A control whose access is missing stays hidden.

| Access | Used for |
| --- | --- |
| `workspace:read` | Finding the active workspace and its folder, and listing workspaces with their agent status |
| `storage:own` | The pinned folder, view choices, Auto Fetch and the guardrail rules |
| `workspace:write` | Opening files and workspaces, and showing an agent's terminal |
| `workspace:create` | Creating a worktree as an Orca workspace |
| `agent:read` | Listing the agents of the focused workspace and following their status |
| `agent:launch` | Starting an agent with a prompt you reviewed |
| `notifications:show` | Reporting clones, new incoming commits, stopped pulls and command results |

The Node.js worker runs with your user account's permissions. Git fetch, push and clone use the configured remotes and your Git credentials; Auto Fetch does so in the background when you turn it on. The plugin sends no telemetry.

## Details and limits

**Repositories and scanning**

- Discovery includes nested repositories, submodules and linked worktrees. It scans up to five levels and skips hidden and common generated directories. It reports up to 200 repositories, 150 changed files per repository and 200 commits per graph; for a larger tree, choose a narrower folder.
- A folder with a single repository starts with it selected. This version runs Git on the local Orca host.

**Changes and diffs**

- Each file can be opened in the editor, discarded (an untracked file is deleted after confirmation), staged or unstaged from its row, and an untracked file can be added to the repository's `.gitignore`.
- Diffs offer unified and side-by-side views with hunk navigation. Partial staging is available for modified text files. Discarding edits asks first and checks the preview before restoring from the index.
- Undo Last Commit applies to unpushed, single-parent commits and keeps the changes staged.

**Branches, tags, stashes and remotes**

- Switch, create, rename, merge, rebase, delete or publish a branch; a remote branch is checked out as a tracking branch, and a branch can be deleted on its remote. Create tags at a commit and delete them.
- Create a stash (staged changes only needs Git 2.35), preview it, apply or pop it, or drop one or all after confirmation.
- Remotes can be listed, added and removed. A password embedded in a remote URL is not shown.
- From the commit graph: see a commit's files, copy its id, create a branch or tag there, check it out, cherry-pick or revert it.

**Merge editor**

- **Edit whole file** turns the result into one text field. Complete Merge refuses if the file changed since the editor opened. A file deleted on one side offers Keep File or Delete File; a binary or very large file offers each side as a whole.

**Git view**

- Orca gives an editor view the text of a file but not its path, so the view finds the file by matching its saved content against the repositories of the folder; files saved in the current session are known by path. A file with unsaved edits that was not matched yet asks you to save it or to name its path. Staging and blame need the saved file.
- Orca has no plugin interface for gutters in its own Source editor, which is why these controls live in the Git view. It is offered for common source, text and configuration file types.

**Agents**

- Starting an agent sends it a prompt; the plugin does not read the agent's answer.
- Orca waits for the guardrail's answer only from Claude Code running in one of its terminals. Agent chats are not asked, and other agents report their commands without waiting, so neither is stopped. The check reads the command line, so a script that runs Git inside itself is not seen.
- The command palette has Fetch All Repositories, Pull All Repositories (Fast-Forward), Sync All Repositories, Fetch Active Workspace and Sync Active Workspace. Pressing the branch in the status bar fetches the active workspace.

**Everywhere**

- Every button and status mark names itself when the pointer rests on it for two seconds.

## Development

```sh
node --test
orca plugin validate .
orca plugin check .
orca plugin dev load .
```

The tests create temporary repositories and local bare remotes. `test/git.test.mjs` covers the Git layer: discovery, status, partial staging, sync, merge topology, the merge document, worktrees, and the diff, content matching and blame behind the Git view. `test/worker.test.mjs` runs the worker against a stand-in for Orca and covers branch, tag, remote, commit, stash, pull, force push, clone and init requests, agent status and launch, the guardrail hook, live refresh and commands. `test/guard.test.mjs` covers how agent command lines are read, and `test/fuzzy.test.mjs` the file filter.

The screenshots show a demo folder in which one feature branch spans several repositories.

## License

MIT. See [LICENSE](LICENSE).
