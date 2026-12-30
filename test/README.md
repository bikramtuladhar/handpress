# Checking a change

```sh
npm test                              # the parts without a browser, under a second
npm run test:browsers                 # the editor in Chrome, all tests side by side, about a minute
node test/run.mjs browser menu        # only these
SHOTS=/tmp/shots npm run test:browsers    # and keep the screenshots
```

`run.mjs` gives each test its own copy of the project, GitHub stand-in, Worker and ports. Nothing here is
changed, no account is used, and a running `handpress connect` is left alone.

## What to run for a change

| What an editor does | Test | What proves it |
|---|---|---|
| Edits text, undoes, redoes, reloads | `browser` | The draft survives; Undo and Redo bring the right thing back |
| Saves | `browser` | The files in the stand-in repository, and the commit |
| Opens the Guide, as owner and as another editor | `browser` | It opens, with no error on the page |
| Edits in the workspace, on computer, tablet and phone | `workspace` | The canvas, layers and panels, then the saved page |
| Makes a page, keeps it as a draft, publishes it | `drafts` | Visitors get a 404 until it is published |
| Watches a save go live, goes back to an earlier version | `history` | Progress, a failed deploy, and the restored version |
| Edits a block that many pages share | `components` | Every copy is the same after Save |
| Styles with the right-click menu | `menu` | The styles in the saved page |
| Works with the Agent | `agent` | A pretend tool's changes show, save and discard; only the owner has it |

`agent-tools`, `signin` and `service` download the real tools (`service` needs a Mac), so they are run by hand:
see the top of each file.

## What hides a bug

- **Being the owner.** The owner sees the AI buttons and other editors do not. `editor2@example.com` is an
  editor who is not the owner: check what both see.
- **One layout.** `browser` is the compact editor and `workspace` the wide one. Many functions serve both.
- **An error nobody asserts.** Collect `pageerror` and compare it with `[]` at the end.
- **The demo.** `demo/editor.js` is a copy of the editor. Run `npm run demo:build` after changing `src/editor.js`.

A fix comes with a check that fails without it.
