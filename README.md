# Git Workspace for Orca

![Git Workspace: the repositories of an Orca workspace with their branches and status, beside the changes and commit graph of one](images/cover.png)

**One feature, many repositories.** Git Workspace puts every repository of an Orca workspace into one panel: see where a feature stands, commit and sync each part, and hand work to Orca's agents.

## Install

In Orca, open **Settings → Plugins → Add plugin → From a Git URL** and enter:

```
https://github.com/ShawNova/orca-git-workspace/releases/tag/v1.1.1
```

Requires Orca 1.4.300 and Git 2.36, or newer.

## Tour

### One feature, many repositories

![Eight repositories sharing a feature branch with their status, their changes listed together, and the commit graph of one of them](images/overview.png)

Branch, changes and sync state of every repository the feature touches, with their changes and commit graphs side by side.

### Review and commit across repositories

![A fuzzy filter matching changed files in three repositories, a folder tree of staged and unstaged files, and a diff with hunk staging](images/changes.png)

One fuzzy filter for all repositories. Stage by file, folder, hunk or line, and commit each repository in place.

### Keep every repository in step

![The menu acting on all repositories, a pull by rebase for a diverged branch, and the worktrees of a repository](images/sync-worktrees.png)

Fetch, pull, push or sync everything at once. Rebase or merge a diverged branch. Keep other branches as worktrees, Orca's included.

### Pull requests for every repository

Each repository shows the pull request of its branch, with its checks. Open one for a single branch, or one per repository for a branch they share, linked to each other. Read the description, checks and diff, merge, or check a pull request out in a worktree workspace where an agent reviews it.

Uses the [GitHub CLI](https://cli.github.com): install it and run `gh auth login` once.

### Made for Orca workspaces and agents

![A prompt handing conflicts to an agent, a worktree created as an Orca workspace with an agent, and the guardrail rules](images/agents.png)

See which agents are busy, hand them a conflict or a review, start one in a new worktree workspace, and keep risky Git commands for yourself.

### Resolve conflicts three ways

![The merge editor with two conflicts, both sides above an editable result, beside the panel listing the conflicted file](images/merge-editor.png)

Both sides and the base for each conflict, an editable result, and Complete Merge when none is left.

### Git in the editor

![A file in the Git view with changed lines marked and one change open with Stage and Revert, and the same file with blame](images/git-view.png)

A Git view beside Source marks every changed line. Stage or revert one change, and read blame.

### The rest of Git, one click away

![The grouped menu of a repository, the details of a commit opened from the graph, and the history of a file](images/more.png)

Amend, undo, stash, branches, tags, remotes, clone, commit details and file history.

## Access

Orca asks you to approve these once. A control whose access is missing stays hidden.

| Access | Used for |
| --- | --- |
| `workspace:read` | The active workspace, its folder, and agent status per workspace |
| `storage:own` | Your pinned folder, view choices and guardrail rules |
| `workspace:write` | Opening files, workspaces and agent terminals |
| `workspace:create` | Creating a worktree as an Orca workspace |
| `agent:read` | Listing the agents of the workspace |
| `agent:launch` | Starting an agent with a prompt you reviewed |
| `notifications:show` | Clone, sync and guardrail notifications |

Git runs on your machine with your credentials. The plugin sends no telemetry.

<details>
<summary><b>Details and limits</b></summary>

**Repositories**

- The panel follows the active local Orca workspace; **Choose folder** pins another folder.
- Scans five levels deep, including nested repositories, submodules and linked worktrees. Shows up to 200 repositories, 150 changed files each and 200 commits per graph.
- Click a repository to select it, click again to let go; Cmd/Ctrl-click selects several.

**Changes**

- Commit needs changes and a message. With nothing staged it offers to commit everything.
- Partial staging works on modified text files. Discarding asks first.
- Untracked files can be deleted or added to `.gitignore` from their row.

**Sync**

- Bulk sync only fast-forwards and pushes. Diverged branches are left for Pull (Rebase) or Pull (Merge).
- Force Push asks first and uses `--force-with-lease`.
- Auto Fetch is off by default.

**Pull requests**

- Works with GitHub and GitHub Enterprise through `gh`, which keeps your sign-in; the plugin stores no token.
- A fork opens its pull requests against the remote named `upstream`.
- Creating a pull request publishes or pushes the branch first. Merging merges only the commit you saw, and deletes the branch on GitHub alone, never your local branch or worktree.
- Pull request states refresh at most once a minute, or on Refresh.

**Git view**

- Orca gives an editor view a file's text but not its path, so the view finds the file by its saved content. Staging and blame need the saved file.
- Orca has no gutter interface for its Source editor, which is why these controls live in a separate view.

**Agents**

- Starting an agent sends it a prompt; the plugin does not read the answer.
- Guardrails stop Claude Code running in an Orca terminal. Agent chats and other agents are not stopped, and a script that runs Git inside itself is not seen.

</details>

## Development

```sh
node --test
orca plugin validate .
orca plugin check .
orca plugin dev load .
```

## License

[MIT](LICENSE)
