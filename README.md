# Git Workspace for Orca

Git Workspace brings source control for multi-repository folders into Orca's right sidebar. Each repository has its own checked-out branch, upstream, working-tree status, and commit graph.

## Install

Requires Orca 1.4.300 or newer and Git 2.36 or newer on the Orca host.

- In Orca, open **Settings → Plugins → Add plugin → From a Git URL** and enter `https://github.com/ShawNova/orca-git-workspace/releases/tag/v0.1.0`.
- To run a local checkout, use **Add plugin → From a folder** and select the directory containing `orca-plugin.json`.

Review the access prompt and open **Git Workspace** using the framed commit graph icon in the right sidebar. The panel follows the active local Orca workspace by default. Use **Choose folder** to pin an absolute path that holds several repositories, or **Follow Orca workspace** to switch back.

## Changes, sync, and graph

- The panel is a stack of sections, as in VS Code's Source Control view: **Repositories**, **Worktrees**, **Changes** and **Commit graph**. Click a section's title to fold or unfold it. An open section scrolls on its own, Changes and Commit graph share the height that is left, and the panel remembers which sections were open.
- **Repositories** lists every repository in the folder with its branch and status, and the linked worktrees of those repositories wherever their folders are (Orca keeps the ones it creates outside the project); they carry a `worktree` badge. Click a repository to select it and open its changes; click it again to let go of it. Cmd/Ctrl-click shows several side by side, and **Changed** selects every repository with edits. Worktrees and Commit graph follow the selection. A folder with a single repository starts with it selected.
- **Changes** shows the selected repositories, or every repository and worktree, each folded with its count, while none is selected. An unfolded repository has a commit box, the **Commit** button, and separate **Staged Changes**, **Changes**, and **Merge conflicts** groups. One filter box covers every repository shown: letters match in order and words in any order (`ats` finds `auth.ts`, `md docs` finds `docs/setup/install.md`), matching repositories unfold, the others step aside, and the matched letters are marked. The list and tree buttons in the pane header switch layouts, and the choice is remembered. The tree folds folders, joins single-child folder chains, and stages or unstages a whole folder. Each file can be opened in the editor, discarded (an untracked file is deleted after confirmation), staged or unstaged from its row, and an untracked file can be added to the repository's `.gitignore`.
- **Diff** offers unified and side-by-side views, old and new line numbers, and hunk navigation. Stage or unstage an entire file, a hunk, or selected lines. Partial staging is available for modified text files. Discarding tracked working-tree edits requires confirmation and checks the preview before restoring from the index.
- **Commit** is enabled once there are changes and a message, and supports **Cmd/Ctrl+Enter**. It commits what is staged; with nothing staged it offers to stage and commit every change, and can be told to do so without asking. A repository without changes shows no commit box or button; when its branch has something to push or pull, **Sync Changes** or **Publish Branch** takes their place. The repository menu also offers Commit All, Commit (Signed Off), Commit & Push, Commit & Sync, Amend, Commit Empty, Undo Last Commit and Discard All Changes. Undo applies to unpushed, single-parent commits and keeps the changes staged.
- **Branches** lists local branches, remote branches and tags. Switch (a remote branch is checked out as a tracking branch), create, rename, merge, rebase, delete, or publish a branch, delete a branch on its remote, and delete a tag. Create a stash, preview it, apply or pop it, or drop one or all after confirmation. Stashing only staged changes requires Git 2.35 or newer.
- **Worktrees**, directly under the repositories, lists the working trees of the selected repository: each with its branch, its folder, and marks for the main folder, the one shown, locked and missing ones. A worktree is another folder of the same repository with its own branch checked out, for working on two branches at once. **New worktree** adds one for a new or existing branch (by default in `<repository>.worktrees/`). Click a worktree to show its changes; ↗ opens its Orca workspace, and ⋯ gives its path, lock, unlock and remove.
- **Fetch**, **Pull**, and **Push** are available separately. **Sync all** previews the repositories that are clean and track an upstream, and then fetches before fast-forwarding or pushing them. Pull fast-forwards only, and bulk sync skips divergent branches. Each repository reports its own result.
- A branch that diverged from its upstream offers **Pull (Rebase)** and **Pull (Merge)**; a conflict stops in the operation for you to resolve in Changes. **Force Push** replaces the upstream branch after confirmation and uses `--force-with-lease` against the commit it just fetched. **Fetch (Prune)** fetches every remote and drops remote-tracking branches that were deleted there, and **Push Tags** sends local tags.
- **Remotes** lists the remotes of a repository, and adds or removes one. A password embedded in a remote URL is not shown.
- The **⋯** button in the panel header acts on the whole folder: Fetch All, Fetch (Prune), Pull All, Push All and Sync All; **Clone Repository** and **Initialize Repository** create a repository in a new subfolder; **Auto Fetch** fetches every upstream every three minutes while it is on. It is off by default.
- **Commit graph** follows the selected repository and shows the current branch and upstream together. Filter refs, select a commit to see its changed files, copy its id, create a branch or tag there, or check out, cherry-pick, or revert it after confirmation. Use **History** and **Blame** from file diffs or the repository menu.
- Every button and status mark names itself when the pointer rests on it for two seconds.
- The Orca status bar displays the active Git workspace's branch, a `*` when it has changes, and its incoming and outgoing counts. A container folder's repository branches are displayed in the panel.

## Merge editor

Opening a conflicted file shows Git's three-way merge one conflict at a time: **Incoming** and **Current** side by side (and **Base** on request), with the lines each side changed highlighted, above an editable **Result**. Tick a side to accept it, tick both to keep both in that order, type in the result to resolve by hand, or choose **Neither**. Changes that do not conflict are already merged. **Edit whole file** turns the result into one text field. **Complete Merge** is available once no conflict is left: it writes the result to the file and stages it, and refuses if the file changed since the editor opened. A file deleted on one side offers Keep File or Delete File, and a binary or very large file offers each side as a whole. The repository menu continues or aborts the merge, rebase, cherry-pick or revert.

## Git view in the editor

Files open in Orca's editor gain a **Git** view beside **Source**. It shows the file with a marker beside every added, changed and deleted line, compared with the Git index, and follows unsaved edits.

- Click a marker to see the previous lines, then **Stage** that change or **Revert** it. Revert edits the buffer like typing does, so save to keep it.
- **Blame** shows who last changed each line, and **Stage File** stages the whole file.
- A file with conflict markers shows each conflict with **Accept Current**, **Accept Incoming** and **Accept Both**, and **Merge Editor** opens the three-way editor in the tab.

Orca gives an editor view the text of a file but not its path, so the view finds the file by matching its saved content against the repositories of the current folder. A file with unsaved edits that was not matched yet asks you to save it or to name its path. Staging and blame need the saved file. Orca has no plugin interface for gutters in its own Source editor, which is why these controls live in the Git view. The view is offered for common source, text and configuration file types.

Discovery includes nested repositories, submodules, and Git worktrees whose directories are in scope. It scans up to five levels and skips hidden and common generated directories. It reports results up to 200 repositories, 150 changed files per repository, and 200 commits per graph. For a large tree, select a narrower folder. This version runs Git on the local Orca host and needs Git 2.36 or newer for worktree listing.

The source control workflow follows the [VS Code built-in Git documentation](https://code.visualstudio.com/docs/sourcecontrol/overview).

## Working with Orca's workspaces and agents

- **Agent status.** The agents of the focused workspace are listed above the repositories with what they are doing; press one to show its terminal. A repository that is itself an Orca workspace shows a dot when an agent there is working, needs you, or finished unread.
- **Hand a Git task to an agent.** The conflict group and the repository menu offer **Ask Agent to Resolve Conflicts** and **Ask Agent to Review Changes**. You choose the agent and can edit the prompt before it starts in the workspace that holds the repository. The plugin starts the agent and sends the prompt; it does not read the agent's answer.
- **Worktree, workspace and agent in one step.** For a repository that is an Orca project, **New Worktree** can create the worktree as an Orca workspace and start an agent there with a task. Worktrees that are Orca workspaces open from the Worktrees pane, and changed files open in the editor.
- **Agent guardrails** (⋯ → Agent Guardrails). Before an agent runs a shell command, the plugin reads it for `git push --force`, `git reset --hard` and `git clean --force`, and refuses them with a reason the agent sees; `--force-with-lease` stays allowed. Refusing `git branch -D` and commits or pushes on protected branches is optional. Each refusal is listed in the dialog and raises a notification. Orca only waits for this answer from Claude Code running in one of its terminals: agent chats are not asked, and other agents report their commands without waiting, so neither is stopped. The check reads the command line, so a script that runs Git inside itself is not seen.
- **Live refresh.** The panel updates as soon as you save a file in Orca's editor, an agent in a terminal finishes a tool call, any agent changes status, or Orca creates or removes a workspace. Saved files are also remembered by path, so the Git view names them at once even when two files have the same content.
- **Commands.** The command palette has Fetch All Repositories, Pull All Repositories (Fast-Forward), Sync Eligible Repositories, Fetch Active Workspace and Sync Active Workspace. They work with the panel closed and report through a notification. Pressing the branch in the status bar fetches the active workspace.
- **Notifications** report a finished or failed clone, new incoming commits found by Auto Fetch, a pull that stopped on conflicts, and the outcome of a command.

### Access

Orca asks you to approve these when the plugin is added or changes them. A control whose access is missing stays hidden.

| Access | Used for |
| --- | --- |
| `workspace:read` | Finding the active workspace and its folder, and listing workspaces with their agent status |
| `storage:own` | The pinned folder, view choices, Auto Fetch and the guardrail rules |
| `workspace:write` | Opening files and workspaces, and showing an agent's terminal |
| `workspace:create` | Creating a worktree as an Orca workspace |
| `agent:read` | Listing the agents of the focused workspace and following their status |
| `agent:launch` | Starting an agent with a prompt you reviewed |
| `notifications:show` | The notifications listed above |

The Node.js worker runs with your user account's permissions. It reads Orca workspace metadata and stores the optional pinned folder in plugin storage. Git fetch, push and clone use the configured remotes and your Git credentials; Auto Fetch does so in the background when you turn it on. The plugin sends no telemetry.

## Development

```sh
node --test
orca plugin validate .
orca plugin check .
orca plugin dev load .
```

The integration tests create temporary repositories and a local bare remote. They verify discovery, worktree management, rename paths, working-tree status, partial staging, safe sync, merge topology, the three-way merge document, and the line diff, content matching and blame behind the editor's Git view. `test/worker.test.mjs` runs the worker against a stand-in for Orca and covers branch, tag, remote, commit, stash, pull, force push, clone and init requests, agent status and launch, the guardrail hook, live refresh and commands. `test/guard.test.mjs` covers how agent command lines are read. See the [Orca publishing guide](https://orca.dev/docs/plugins/publish) for community catalog releases.
