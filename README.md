# Git Workspace for Orca

Git Workspace brings source control for multi-repository folders into Orca's right sidebar. Each repository has its own checked-out branch, upstream, working-tree status, and commit graph.

## Install

Requires Orca 1.4.300 or newer and Git 2.31 or newer on the Orca host.

- In Orca, open **Settings → Plugins → Add plugin → From a Git URL** and enter `https://github.com/ShawNova/orca-git-workspace/releases/tag/v0.1.0`.
- To run a local checkout, use **Add plugin → From a folder** and select the directory containing `orca-plugin.json`.

Review the access prompt and open **Git Workspace** using the branch icon in the right sidebar. The panel follows the active local Orca workspace by default. Use **Choose folder** to pin an absolute path that holds several repositories, or **Follow Orca workspace** to switch back.

## Changes, sync, and graph

- **Changes** shows the current branch, tracked upstream, incoming/outgoing counts, and unmerged, staged, and unstaged files by repository. Select a file to preview its diff. Stage or unstage files individually or as a group. Commit staged changes with **Commit staged** or **Cmd/Ctrl+Enter**.
- **Branches** lists local branches and shows which are checked out in worktrees. Switch branches, create a branch at HEAD, or publish a new branch to a configured remote.
- **Sync eligible** previews the repositories to sync before starting. Each operation fetches the configured upstream, then fast-forwards incoming commits or pushes outgoing commits. Repositories with uncommitted changes, conflicts, or divergent history require separate attention. Each repository reports its own result.
- **Graph** shows a separate commit graph for each repository, with merge connections and branch, remote, and tag labels. Filter to the current branch or a local branch, or select a commit to see its author, changed files, and patch.
- The Orca status bar displays the active Git workspace's branch. A container folder's repository branches are displayed in the panel.

Discovery includes nested repositories, submodules, and Git worktrees whose directories are in scope. It scans up to five levels and skips hidden and common generated directories. It reports results up to 200 repositories, 150 changed files per repository, and 200 commits per graph. For a large tree, select a narrower folder. Version 0.1.0 runs Git on the local Orca host.

The Node.js worker runs with your user account's permissions. It reads Orca workspace metadata and stores the optional pinned folder in plugin storage. Git fetch and push use the repository's configured remotes and Git credentials. The plugin sends no telemetry.

## Development

```sh
node --test
orca plugin validate .
orca plugin check .
orca plugin dev load .
```

The integration tests create temporary repositories and a local bare remote. They verify discovery, Git worktrees, rename paths, working-tree status, safe sync, and merge topology. See the [Orca publishing guide](https://orca.dev/docs/plugins/publish) for community catalog releases.
