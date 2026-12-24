# Handpress

**Let a client edit a hand-written static site — the real pages, in place, in the browser.**
No CMS, no build step, no database. Every save is a git commit.

[![test](https://github.com/bikramtuladhar/handpress/actions/workflows/test.yml/badge.svg)](https://github.com/bikramtuladhar/handpress/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/handpress.svg)](https://www.npmjs.com/package/handpress)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![agent skill](https://img.shields.io/badge/agent%20skill-handpress-1f883d.svg)](https://www.skills.sh/bikramtuladhar/handpress)

### ➜ [Try the demo](https://handpress-demo.bikramtuladhar2011.workers.dev) — no sign-up; it's a real page and you really edit it
### 📖 [Documentation](https://bikramtuladhar.github.io/handpress/)

<sub>An independent open-source project, not affiliated with Anthropic, OpenAI or opencode. See the [Disclaimer](#disclaimer).</sub>

![Click the heading, type a new one, press Save, and follow it until it is live](docs/images/edit.gif)

```
visitor   →  your static site, exactly as you built it

editor    →  /admin  →  sign in with Google
          →  clicks the page and types
          →  Save    →  one commit  →  live
```

![The editor: layers, the page, and the selected block’s panel](docs/images/editing.png)

## Why

Most CMSs ask you to break a design into templates and move the words into a database. That is
the right trade for a publication with a thousand posts. It is the wrong trade for a brochure
site of ten careful pages, where the layout *is* the product and the owner wants to fix a date
or swap a photograph twice a year.

Handpress keeps the HTML as the source of truth and teaches the browser to edit it.

- **No templating.** Your markup is untouched except for a small `data-e` key per editable element.
- **No database.** Files in git. Before Save the editor has its own Undo; after it, every save is a checkpoint you can look at and go back to. Backups are your repository.
- **No build.** One JavaScript file, loaded only for signed-in editors. Visitors download nothing.
- **Clean diffs.** A changed sentence is a one-line diff you can review in a pull request.
- **Your design first.** The style panel offers your own CSS variables before any other colour, and new entries start as copies of existing ones.

## Features

Everything Handpress does, by task. The clips are recorded in the real editor on the example bakery site; in the
two Agent clips the answers are scripted. Jump to: [Edit](#edit-the-page) · [Style](#style-it) ·
[Build](#build-pages-and-sections) · [AI](#ask-ai) · [Save and go back](#save-publish-go-back) ·
[Developers](#for-the-developer)

### Edit the page

| | |
|---|---|
| **Workspace** | The page sits in the middle as a canvas: pages, layers and blocks on the left, the selected block's properties on the right, tools on top (text **T**, image **I**, box **B**, section **S**, form **F**), zoom and phone / tablet / desktop widths. On a tablet or phone the panels open from a tab bar at the bottom. Where the site forbids frames, the editor runs in the page itself, with the same panels and one bar. |
| **Text** | Click and type. Bold, italic, links (address, text, new tab). Colour, size and font for selected words or a whole block. Pasted text arrives plain. |
| **Images** | Click to replace (resized in the browser first) and edit the alt text. |
| **Video and audio** | YouTube embeds take a new link; audio players take a new file (mp3, m4a, ogg). |
| **Drop-downs** | Click a `<select>` to edit its options (label and value). |
| **Site data** | A form over your JSON data file, for lists the site renders from data. Lists on the page get handles too (move, duplicate, edit, remove, add, add images), and redraw as they change. |
| **Page settings** | Title, meta description, and the text shown when the page is shared. |
| **Guide** | Short help by task (add, arrange, style, AI, pages, saving), with buttons that take you there, and your own tips for each page with *Show me*. A three-line welcome shows once. |

![The site data panel: a form for the bakery’s markets](docs/images/site-data.png)

### Style it

![Right-click a heading, make it larger and italic](docs/images/style.gif)

| | |
|---|---|
| **Right-click** | Font, size, bold, italic, underline, capitals, alignment, text and background colours, corners and shadow, for the block or only the selected words. **Copy style** and **Paste style** carry a look to another block or page. In the phone view, block changes apply to phones only. Shift + right-click opens the browser's own menu. |
| **Design** | A side panel for the selected block: text, size, space, colours (your own CSS variables first), corners, shadow, layout and background image. In the **Phone** and **Tablet** views you edit the page at that width, and a style can apply to phones only. |

![The phone view: style changes here apply to phones only](docs/images/phone.png)

### Build pages and sections

![Add a section with three cards, then drag it lower in the list of layers](docs/images/sections.gif)

| | |
|---|---|
| **Sections** | Point between two sections and press **+** to add one: empty, in columns, or ready-made. |
| **Blocks** | Click anything to select it. A small toolbar duplicates, moves, deletes, copies, links or styles it; Esc selects the block around it. Drag it to a new place, or drag its handles to resize it. **+ Add** puts in ready-made text, media, cards and whole sections, or anything copied from any page. Set a block to *Moves freely* to place it anywhere, nudge it with the arrow keys, turn it or change what lies on top. |
| **Layers** | The page as a list of sections and blocks, to find and select what is hard to click, or to open pop-ups and hidden parts for editing. Drag to move, double-click to rename, the eye hides, right-click for more. |
| **New pages** | With `newPages` on, **New page** copies the page you are on or makes an empty one (your head, header and footer around a blank canvas). It is a draft that only you see, in this browser, until you tick it in **Save** (with the PHP back end it is published at once). Click the canvas to start from a **starter kit** (landing page, studio / portfolio, the bakery example), a section, or a description for the AI. Starting from nothing? `npx handpress blank public/index.html`, or `--kit landing` (`studio`, `bakery`) for a keyed first draft. |
| **Forms** | A contact, sign-up or request form, or an empty one. Add, reorder and require fields; choose the kind of answer and its choices; set what visitors read after sending. Needs somewhere to send to, see [Forms](#forms). |
| **Components** | Mark any block `data-component="name"` (a nav, a footer, a call-to-action, a card used twice on one page) and every copy, on every page, stays the same: edit, duplicate or remove inside one copy and all of them change, live and on Save. Plain HTML, no build: visitors get static markup. |
| **Shared blocks** | Edit the header or footer once; it is written to every page. |

### Ask AI

![Select the heading, ask for something shorter and warmer, and see the new version before saving](docs/images/agent.gif)

| | |
|---|---|
| **AI** | For the site's owner, with their own [Claude Code](https://code.claude.com), [Codex](https://openai.com/codex) or [opencode](https://opencode.ai), running inside the browser, on your own account. Select a block, say what you want, and choose how much may change: **only this** block's look, **everything inside** it, **only the words**, or **add** something inside or below. An empty box or section gets **Fill**; with nothing selected it adds a section. For bigger work, write it in the **Agent** panel, or choose **Chat** there to talk it through first. The result shows on the canvas; nothing is live until **Save**. Chats are kept in that browser: carry on after a reload, open an earlier one, switch to another tool halfway, or delete it. Unsaved changes are kept there, too, and **Refresh** draws the page again with every one of them. See [The agent](#the-agent). |
| **Chat** | Talk about the site first: the tool reads it and answers, and cannot change anything. **Make this change** then does what you agreed. |
| **Your choice of tool and model** | Claude Code on your Claude plan, Codex on your ChatGPT plan, or opencode with its free models or your opencode account. Pick the model from the list each tool offers. |
| **It knows where you look** | Each request says which page and sections are on screen and which element is selected, so “make this shorter” is enough. |
| **Live preview** | Edits show on the page while the tool works, marked **Not saved yet**. Then **Save**, **Edit it first** or **Discard**. |
| **Helper that looks after itself** | On a Mac, install it once: it starts at login, and the panel offers **Update** when there is a new version. |

![Ask what is missing on the page, then let the Agent make the change](docs/images/chat.gif)

### Save, publish, go back

![Open Checkpoints, look at the first version, and go back to it](docs/images/checkpoints.gif)

| | |
|---|---|
| **Drafts** | Unsaved edits are kept in the browser through Preview, page changes and reloads, with a counter. Undo / Redo. One Save commits every edited page. |
| **Publishing** | After Save the canvas keeps showing the saved version, also after a reload, with a card that follows the deploy step by step until it is live. If a deploy fails, it says where it stopped and can try again. |
| **Checkpoints** | Every save is listed, newest first. Look at an earlier version on the canvas, go back to it, undo the last save, or name one to find it later. Going back is a new commit with the old content (pages, styles, pictures, translations; never the Worker or its config), so it can be undone, too. |

### For the developer

| | |
|---|---|
| **Your HTML stays yours** | Hand-written pages, plus one small `data-e` key per editable element. No templates, no database, no build. |
| **Git is the history** | One commit per Save, with small diffs. Checkpoints show who made each save. |
| **Two back ends** | A Cloudflare Worker that commits to GitHub, or PHP on ordinary hosting, where a save is live at once. |
| **Closed by default** | Google sign-in with a list of allowed addresses. Only the pages, data files and folders you name can be read or changed. See [Security](#security). |
| **Safe with two editors** | If someone else saved in between, the save is refused instead of overwriting their work. |
| **Nothing for visitors** | The editor loads only for people who are signed in. No tracking. |
| **Command line** | `install`, `keys`, `components` (with a check for CI), `blank` and `agent`. |
| **Fits your site** | Hooks for your form markup, new pages, lists drawn from data, the brand voice for AI, and tips for your editors. |
| **Translations** | Pages a script builds can be edited for their words only. See [Generated pages](#generated-pages). |

## Quick start

```sh
npm i -D handpress

npx handpress install ./public                                  # editor.js + admin.html
npx handpress keys "public/*.html" --global "header, footer"     # add the editing keys
npx handpress components "public/*.html"                          # check shared components match (exit 1 if not)
```

Then one line in your site's own JavaScript, so visitors never load the editor:

```js
if (/(?:^|;\s*)ed=1/.test(document.cookie)) {
  var s = document.createElement('script'); s.src = '/editor.js'; s.defer = true;
  document.head.appendChild(s);
}
```

And a back end. On Cloudflare, point a Worker at `src/worker.js`:

```jsonc
"vars": {
  "GITHUB_REPO": "you/your-site",
  "GITHUB_BRANCH": "main",
  "SITE_DIR": "public",                            // the repo folder holding the site ("" if it's the root)
  "GOOGLE_CLIENT_ID": "…apps.googleusercontent.com",
  "EDITOR": {
    "pages": ["index.html", "about.html"],        // the only pages that can be edited
    "dataFiles": { "data.js": "Opening times" },   // window.NAME = { …valid JSON… };
    "globalBlocks": ["header", "footer"],          // edited once, written to every page
    "uploadDir": "uploads",
    "forceVisible": "[data-reveal]",               // if you animate things into view
    "newPages": false                              // true: editors may create name.html pages
  }
}
```

```sh
wrangler secret put GITHUB_TOKEN     # fine-grained, this repo only, Contents and Actions: read and write
                                     # (Actions is for the deploy's progress and "Try again"; without it, progress is an estimate)
wrangler secret put SESSION_SECRET   # openssl rand -hex 32
wrangler secret put ADMIN_EMAILS     # comma-separated Google addresses allowed to edit
```

Create a Google OAuth client (Web application), list your site's origin under *Authorized
JavaScript origins*, deploy, and visit `/admin`.

Not on Cloudflare? The PHP half ships with it, and saves publish **instantly** because the files
are right there:

```sh
npx handpress install ./public_html --php     # api.php + Apache templates + sample settings
```

[Step-by-step guide for cPanel hosting](https://bikramtuladhar.github.io/handpress/cpanel.html) ·
[notes for other hosts](docs/other-hosts.md)

## Components

A block that appears more than once (the site's nav, its footer, a booking banner on five pages, a
card shown twice on one page) is one component. Mark each copy with the same name, as plain HTML:

```html
<header data-component="site-header">…</header>
<aside data-component="book-cta">…</aside>      <!-- on any page, any number of times -->
```

`handpress keys` gives every copy the same keys, named after the component (`site-header.t3`),
numbered inside each copy. In the editor, hovering a copy says it is shared; an edit to any copy
(text, links, images, style, duplicate, move, remove, AI) shows on every copy on the page at once,
follows to every other page in the draft, and is written to every copy on Save. Copies that had
drifted apart are mended to match the copy that was edited. A nav link's `aria-current` stays per
page.

Copies changed by hand drift. `npx handpress components "public/*.html"` lists each component
and its copies and exits 1 when they differ (a CI check); `--sync --from public/index.html` makes
every copy like the one in that page.

## Forms

Handpress makes the form; your site receives it, so the form tools show only when you say how. Set
`forms` in `window.EDITOR_HOOKS`, with your own classes and markup (all optional):

```js
window.EDITOR_HOOKS = {
  forms: {
    classes: { form: 'form', field: 'field', label: 'label', input: 'input', textarea: 'textarea' },
    style: 'display:grid;gap:24px',                                   // on the <form>
    button: '<button class="btn" type="submit" data-e="t0">{send}</button>',
    section: '<section data-e="i0"><h2 data-e="t0">{title}</h2>{form}</section>'
  },
  newPage: (doc, file, copy) => {}                                    // adjust a page before it is created
};
```

Each form is a plain `<form data-form="Its name" data-thanks="Text after sending" action="/api/form">`,
and each question in it has `data-field`. Collect them in your site's script and send them to your
handler, ignoring anything with the hidden `company` field filled in: only bots do that.

## Generated pages

Pages a script builds from others (translations) go in `textPages` as well as `pages`. Their words
can be edited, while layout, blocks and design are hidden, because the next build would overwrite
them. Your build must read the edited words back before it regenerates the page.

Names are lowercase letters, digits and dashes. `globalBlocks` still works: it is the same idea
for a header and footer found by selector, one per page.

## The agent

Optional, Worker only. All of Handpress's AI runs here: the real command-line tool of your choice, inside
your browser, in a small Linux ([unkernel](https://www.npmjs.com/package/unkernel)). No server in between,
no build job. Only `AGENT_OWNER` sees it, because a personal plan is not for serving other people; other
editors, and sites on the PHP back end, have the editor without AI.

| | Runs on | Download, once | Speed |
|---|---|---|---|
| [Claude Code](https://code.claude.com) | Your own Claude account, in any way Claude Code can sign in | 165 MB | Starts in seconds |
| [Codex](https://openai.com/codex) | Your ChatGPT plan | 166 MB | Starts in seconds |
| [opencode](https://opencode.ai) | Its free models, no account needed; more with your opencode account | 78 MB | Up to a minute to start after each page load, then slower than the others |

1. Set the Worker secret `AGENT_OWNER` to the owner's email (also in `ADMIN_EMAILS`).
2. On the owner's Mac, run `npx handpress agent install https://your-site` once. A web page cannot open plain
   network connections, so this small helper carries the tool's, to its maker only. It starts by itself at login.
   On other computers, run `npx handpress agent https://your-site` and leave it running.
3. Open **Agent** in Chrome or Edge on that computer, allow access to the local device if asked, choose a
   tool, and sign in once (opencode's free models need no sign-in). The browser keeps the tool. Change the
   tool at any time under **Works with**; a chat goes on where it was.

The helper answers only on that computer (`127.0.0.1:4117`), and only the sites it was installed for may show it.
It works on that same computer only. No other device, on your network or outside it, can reach it, and there is no
option to open it up; Claude Code's own Remote Control is switched off in it, too.
When there is a newer version, the panel offers **Update**: it is downloaded from this repository, tried, and only
then used. `agent status` says whether it runs, `agent uninstall` removes it, and signs out of ChatGPT. All of it is in
`~/.handpress` and one file in `~/Library/LaunchAgents`.

You sign in to Claude Code on **its own sign-in screen**, which the panel shows in a small terminal: a Claude
subscription, an Anthropic Console account, Amazon Bedrock or Google Cloud. **API key and other ways** has an
Anthropic API key, Microsoft Foundry, and a place for Google Cloud's key file. There is no `aws`, `gcloud` or `az` program
in there, so cloud providers need a key, not a login through those. If your company has its own gateway for Claude
Code, name it when you start or install the helper: `--allow=gateway.example.com`.

Codex has a **Continue with ChatGPT** button, OpenAI's [sign-in for apps](https://developers.openai.com/siwc). You allow
Handpress to use your ChatGPT plan on OpenAI's own page, and the panel says when the plan is used, with a link to
**Manage usage**. The helper keeps this sign-in in one file on your computer that only your user account can read,
`~/.handpress/chatgpt.json`. Only the browser you signed in with can use it, and the commands Codex runs cannot see it.
**Codex's own sign-in** is there as well.

**Continue with ChatGPT** is new and has not yet been confirmed with a paid ChatGPT plan. If it fails, use **Codex's own
sign-in**.

opencode works without an account. **Continue with opencode** signs in to your opencode account, for the models paid from
your balance or Go plan; they are marked in the list, and a free one stays the default.

**Before you use it:** each tool belongs to its maker and is used under its maker's terms, on your own account. See the
[Disclaimer](#disclaimer).

The panel has two modes. **Change the site** edits a copy, and you see the result before saving it. **Chat** is a
conversation: the tool reads the site and answers, cannot write anything, and you can go on editing meanwhile.
**Make this change** then does what you talked about. Both are the same chat, so you can switch at any time.

Under **Model** you choose from what the tool itself offers: Claude Code lists the models of your account, Codex its
own catalogue or those of your plan, opencode its free ones and, with an account, the paid ones. **Default** leaves the choice to the tool.

opencode's free models come from several companies. By default it uses one that, by
[opencode's terms](https://opencode.ai/docs/zen/#privacy), does not keep or train on what it is sent. Those
that may are marked in the list. Free models come and go.

Optional: write the site's rules for the tool in `.github/agent.md`, a brand voice and quick actions in
`window.EDITOR_HOOKS.ai` (`{ context, actions: [[label, instruction]] }`), and set `"agentCommand"` in the
`EDITOR` config if the owner starts the helper in another way.

The tool gets a copy of the site's text files with your unsaved edits. Each request also says where you are
looking: the page, the sections on screen, and the selected element with its HTML, its line numbers and the
style rules that reach it, so it can start there instead of searching.

While it works, editing waits, and each edit shows on the canvas as it is made, scrolled to the changed
element and marked **Not saved yet**. Click anything in that version to point at it and ask for
another change, **Discard** it, **Edit it first** (it becomes your own draft, to change by hand), or **Save** it as one commit. The marks are never saved. New elements get
their keys, and a shared component changed on one page is copied to the others.

What keeps it safe:

- The helper listens on `127.0.0.1` only, turns away anything that does not come from the same computer, lets only
  the site you named show it, and connects only to
  Anthropic (`api.anthropic.com`, `claude.ai`, `claude.com`, `platform.claude.com`, `sso.claude.com`,
  `console.anthropic.com`), OpenAI (`auth.openai.com`, `chatgpt.com`), `opencode.ai`, and the cloud providers Claude
  Code can use (Amazon Bedrock, Google Cloud's `aiplatform`, Microsoft Foundry, and their sign-in addresses), port 443. The traffic is encrypted from the tool to
  its maker; the helper cannot read it.
- Your sign-in stays in this browser, under the helper's address. Your website cannot read it.
- Claude Code and opencode can read, search, edit and write files in the copy, and have no shell. Codex works
  with shell commands; its own sandbox runs them, with that copy to write in, no network and no sight of any
  sign-in.
- Only site content is accepted (`SITE_DIR` and `i18n/*.json`), never workflows, server code, config or the
  editor itself. The panel checks this, and the Worker checks it again.
- Until you save, its pages are shown in a sandbox that cannot reach your sign-in.
- Each download is checked against a known checksum before it is used.

## How it works

| | |
|---|---|
| `src/annotate.mjs` | Run over your pages once. Adds `data-e` keys so the editor can match an element in the live page with the same element in the file. |
| `src/editor.js` | The browser half. Fetches the page's **source**, keeps it as a second DOM, and applies each edit to both. |
| `src/agent.js` | The Agent panel's back end: hands out the site's files, and commits what it changed. |
| `src/agent/` | The Agent panel itself: the helper on the owner's computer (`relay.mjs`, and `service.mjs` for starting at login) and the page it serves, which runs Linux and Claude Code, Codex or opencode (`tools.js`). |
| `src/worker.js` | The server half. Google sign-in, a strict allowlist, one commit per save. |

The two-DOM trick is the heart of it. A live page has been rearranged by your own JavaScript:
lists rendered, counters animated, classes toggled. Saving what is on screen would bake all of
that into the file. So the editor edits the *source* by key and writes that; the live page is
only a preview.

Every change is a small operation kept in the browser until Save, so unsaved edits survive
Preview, other pages and reloads (they are replayed on load), and Undo / Redo are just dropping
and restoring the last one. Save replays each edited page's operations onto the current file and
commits everything in one go.

## Security

The trust boundary is the admin list: anyone on it can change any editable file, and editing
HTML means they could insert a script. Keep it short.

Everything else is closed by default:

- Any path not in `pages`, `dataFiles` or `uploadDir` is refused for reads and writes,
  **including for a signed-in admin**.
- Sign-in needs a Google ID token that Google validates, plus a match on the admin list. There
  is no password to guess.
- The session cookie is HttpOnly, Secure, SameSite=Strict — which is also why no CSRF token is
  needed — and writes must be JSON, which a cross-site form cannot send.
- Every save carries the hash each file was loaded at. If someone saved in between, the whole
  save is refused rather than overwriting their work.
- Uploads are limited by extension and directory. On a host that executes files, also deny
  execution in the uploads directory (see `docs/other-hosts.md`), and test it.
- With `newPages`, editors may also create top-level `name.html` pages (never `admin.html`). A
  new file cannot overwrite an existing one: a file sent without a hash is refused if it exists.
- The only outside hosts are `accounts.google.com` (the sign-in button),
  `oauth2.googleapis.com` (checking the sign-in token) and, for the Worker, `api.github.com`
  (reading files and committing saves; `GITHUB_API` overrides it). The Agent
  panel downloads its tool from `registry.npmjs.org` (for opencode also two libraries from
  `dl-cdn.alpinelinux.org`), and talks to that tool's maker. The PHP half writes to disk and never calls
  GitHub. There is no telemetry.

## Working on Handpress

```sh
npm install
npm test            # sessions, the allowlist, the file checks, the keying script
npm run example     # the sample bakery site on wrangler dev
npm run demo:build  # regenerate demo/ from the example
```

`test/agent.mjs` (Claude Code) and `test/agent-tools.mjs` (Codex, opencode) run the real tools against a pretend API; `test/signin.mjs` opens Claude Code's own sign-in screen, signs nobody in, and checks that no other device can reach the helper; `test/accounts.mjs` tests Continue with ChatGPT and opencode's account against pretend makers; `test/service.mjs` installs, updates and removes the helper on a Mac under a test name. `npm run test:workspace` covers the workspace on a computer, tablet and phone, `npm run test:components` shared blocks.
`npm run test:browser` drives the example in a real browser, in the layout for sites that forbid frames — the guide, list handles on the
data-drawn markets with a live redraw, copying a section, text and shared-block edits, duplicate,
undo / redo, a reload mid-draft, the data file, save — against a stand-in GitHub, then checks
what was committed. It needs `playwright-core`, a local Chrome, and the two processes named at the top
of `test/browser.mjs`.

## Using it with an AI assistant

Handpress ships an agent skill — when it fits, how to install it, the failure modes, and what
to verify before handing a site to its owner:

```sh
npx skills add bikramtuladhar/handpress          # Claude Code, Cursor, Codex, OpenCode, and ~75 more
npx skills use bikramtuladhar/handpress@handpress | claude    # or use it without installing
```

Or copy [`skills/handpress/SKILL.md`](skills/handpress/SKILL.md) to `.claude/skills/handpress/SKILL.md`
yourself — it is a plain Markdown file with front matter.

## Status and limits

Early, but not theoretical: it runs a real client site, edited by its owner.

Deliberately missing: server-side drafts (unsaved edits live in one browser), approval workflow,
multiple simultaneous editors (a second concurrent save is refused, not merged), and any
notion of content types. If you need those, use a CMS.

## Disclaimer

**Independent.** Handpress is a free, open-source project. It is not made, endorsed, sponsored or supported by, or
affiliated with, Anthropic, OpenAI, opencode or any other company named here. Claude, Claude Code, ChatGPT, Codex,
opencode and other names belong to their owners, and are used only to say what Handpress works with. The logo on the
**Continue with ChatGPT** button (`src/agent/chatgpt.svg`) is OpenAI's and is not covered by Handpress's MIT license.

**Their programs, their terms.** Handpress contains none of these AI tools. Your browser downloads the one you choose
from npm, as its maker published it, checks it and runs it unmodified. You need your own right to use it, and you use it
under its maker's terms: [Claude Code](https://code.claude.com/docs/en/legal-and-compliance),
[Codex](https://openai.com/policies/terms-of-use/), [opencode](https://opencode.ai/legal/terms-of-service).

**Your account is your responsibility.**

- Use only your own account. Do not share it, let others work through it, or use more accounts to get around a limit.
- Requests count towards your plan's limits, or are billed to your API key or cloud account.
- opencode's terms allow only your own internal use, not work for someone else. For a client's site, choose another
  tool or ask opencode for written approval first.
- The makers decide who may use their tools and how, and can change their rules or limit an account at any time.
  Handpress has no say in that, and cannot promise that a use is allowed. If you are unsure, ask the maker.

**Your sign-in and your content.** You sign in to the tool itself, which keeps the sign-in in your browser. Handpress
does not read it or send it anywhere. **Continue with ChatGPT** is different: there you allow Handpress itself to use your
plan. OpenAI gives it your account number, name, e-mail address and an access token. The helper on your computer keeps
them, without the name, in `~/.handpress/chatgpt.json`, sends them to nobody but OpenAI, and deletes the tokens when you
sign out. Your e-mail address stays there, to suggest the account next time, until you uninstall the helper. OpenAI's
[terms for this sign-in](https://openai.com/policies/sign-in-with-chatgpt-terms/) apply. An API key typed under **API key and other ways** goes only into Claude Code's own
settings, in that browser. What you ask, and the site's text files the tool reads, go to the AI provider you chose, and
its privacy terms apply. Some free opencode models may keep what they are sent and learn from it; they are marked in the list.

**AI can be wrong.** Check every result before you save it, above all where it is about law, health, money or a person.
Each request starts with your own click or Enter, and nothing goes on the site until you save it. What you publish is
your responsibility.

**No warranty.** Handpress is provided as it is, without warranty of any kind, under the [MIT license](LICENSE). Nothing
here is legal advice.

MIT licensed. Issues and pull requests welcome.
