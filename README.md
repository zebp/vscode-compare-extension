<p align="center">
  <img src="assets/icon.png" width="96" height="96" alt="">
</p>

<h1 align="center">Compare & Explore</h1>

<p align="center">See what changed since any commit, right in the files you're working in.</p>

![Exploring a branch, with changed lines marked in the gutter](docs/explore.png)

Added, modified and removed lines are marked in the gutter of your real files, so go to definition, hover and
editing keep working. Handy for reading what an agent did to your code.

## Use

Run **Compare HEAD & Explore…** from the command palette, then press Enter for the branch base, scroll to a commit,
or type a SHA, branch or tag.

<p align="center">
  <img src="docs/pick.png" width="640" alt="Picking a commit to compare against">
</p>

Click a gutter mark to see the old code.

<p align="center">
  <img src="docs/peek.png" width="640" alt="The old code shown inline">
</p>

Run **Toggle Display as Split** (<kbd>⌘⌥\\</kbd>, or <kbd>Ctrl+Alt+\\</kbd>) to flip the current file between the
normal view and old | new side by side.

Click **Exploring since…** in the status bar to exit, change the commit, or update after a rebase. Uncommitted
changes are included.

## Install

```sh
npm install
npm run package
code --install-extension compare-explore-*.vsix
```
