# The browser

A separate Chrome, Brave, Chromium or Edge, on its own profile, one action per command. No daemon: the
session and its refs last from one command to the next. Use `fetch` for everything it can read;
`fetch --browser` when JavaScript fills the page; `browser` for a session that the human opened, or to act.

## The loop

1. `webindex browser open <url> --snapshot`. Only http(s) and `about:blank`; use `extract` for local
   files. After 30 s (`--timeout`) a slow page is returned with a `still loading` note.
2. Read the tree. What you can act on has a ref: `button "Search" [ref=e12]`.
3. Act on one ref: `click e12`, `fill e7 "text"`, `select e9 Beta`, `upload e11 cv.pdf`, `press Escape`.
   `--snapshot` returns the new tree; `--selector <css>` limits that tree, not the action.
4. `wait --text "Results"`, `wait --url /done` or `wait --idle`, then a new snapshot.

`--interactive` lists only the controls, with link targets cut at about 80 characters; the full snapshot has
the whole `/url:`. `snapshot e40` or `--selector <css>` shows one part. `--max-chars` is 20000 by default
and says what it left out.

`fill` and `type` print what the field holds afterwards, because a mask can change it. A password is never
printed. Controls without a unique name show their `type`, `name` and `placeholder`.

## Refs

- A ref lives as long as its element. After a navigation, or when the page redraws a widget, it is stale
  (exit 1): take a new snapshot. Never guess one.
- A ref is `e` and a number. A CSS selector in its place is a usage error (exit 2).
- Tables, figures, articles, forms and `main` have refs too, for `snapshot`, `text` and `screenshot`.
  `click` refuses them (exit 2): click a control inside.
- `click` is a real mouse press at the centre of the element. It is refused if something covers that point,
  and the message lists the controls on top, with refs.

## Read without acting

- `browser text` gives the main content of the current tab without overlays; `text e40` or
  `text --selector <css>` one element; `--markdown` keeps links and lists.
- `screenshot`, with `--full`, a ref or `--selector`; `--out <path>`, else a temp file whose path is
  printed.
- `eval` is for reading only.

## Overlays

What covers the page is listed first, under `overlay (covers the page)`. **Accept, refuse, customise and
close are the user's choices**, although the guard does not stop you: say what the overlay asks and click
what they pick. To read, you need no answer: `browser text` and `fetch --browser` use a copy without it.
A link under an overlay can be opened by its URL, which the error prints; that accepts nothing.

## Safety

- **Ask before anything that cannot be undone**: paying, ordering, deleting, publishing, sending,
  validating, subscribing, booking. A click or Enter whose label looks like that (English or French), and
  the submit of a form with a password, fail with exit 1. Use `--confirm` (`confirm: true` over MCP) only
  after a yes to that very action.
- **Not guarded**: Enter in a textarea, a contenteditable or a chat box without a form, a `select` that
  submits on change, and `eval`. Ask first.
- **A click on a frame is refused**: its content cannot be checked, and a payment button is often one. In a
  frame of the same origin, click the element inside. For another origin, ask, then `--confirm`.
- **The human signs in and solves challenges**, in the window. No stealth, no captcha solver, no sign-in on
  their behalf.
- **Over MCP**, uploads stay under `--extract-root`; without one they need `confirm: true` for the exact
  files. Accepting a dialog that looks irreversible needs it too.

## The human handoff

A blocking challenge ends the command with exit 3, the result still printed and `challenge` in the JSON.
Tell the user, then run `wait --clear` (up to 5 minutes, and it keeps the browser busy). If nobody is there,
use a short `--timeout` and report the page. After a sign-in, `wait --url <pattern>`. A consent wall is not a
challenge.

For one page, `fetch <url> --human` does it all. A native dialog asks the person (**Later** or **Solve it**,
for 2 minutes); on yes the tab comes to the front and the command waits, 300 s by default
(`--human-timeout <s>`), then reads that tab. One answer holds for 10 minutes in the process.
`handoff` is `cleared`, `declined`, `timeout` or `no-window`. `WEBINDEX_HUMAN_ASK` is `ask`, `always` (no
dialog) or `never`.

## Exit codes

0 done. 1 it ran and failed: stale ref, timeout, refusal, no match, page error. 2 wrong call. 3 done, but a
human is needed. Over MCP there is no code: a line `challenge: … (blocking)` follows the result.

## Profiles

- Profiles live in `~/.webindex/browser/profiles/<name>` (`WEBINDEX_BROWSER_DIR`, `--profile <name>`) and
  hold real logins. Logins last between runs.
- `profile import <chrome|brave|chromium|edge|path>` copies the user's session once, from a browser that is
  closed. It is their session: only when they ask. `--force` replaces a profile; `profile reset` deletes one.
- A profile belongs to one kind of browser. Another kind on it fails: use another profile.
- `--cdp <port|url>` or `attach` drives a browser that already runs, on this machine only. `close` forgets it
  and never closes it; it only shuts down a browser that webindex started.
- With another `HOME` on macOS, a new profile uses a mock keychain, and a profile with real logins is
  refused.
- While the browser runs, its debug port is open to every local process. Finish with `close`.

`fetch --browser` opens a small window in the background, on the same profile, and closes its tab.
`WEBINDEX_BROWSER_FETCH` is `off` (default), `fallback` (only when the plain read fails) or `always`.

## Record the JSON behind a page

`--capture` on a command records the JSON that the page fetches while that command runs; give it to each
`scroll bottom` of an endless list. `network list`, `network get <n>`, `network clear`. Headers are not
stored and named secrets become `[redacted]`, but other bodies are kept as sent: clear the log after a
session with private data.

## Limits

- Frames of another origin are not in the snapshot.
- In the CLI, a dialog is dismissed as it opens, and the result says so. One that opens between two commands
  freezes the tab: answer it in the window, or `close`. Over MCP, `webindex_browser_dialog` answers it.
- "browser busy" means that another command holds the lock.

## Ads

Brave blocks them on its own (`--browser-kind brave`, with its own `--profile`). For Chromium and Brave,
`WEBINDEX_BROWSER_EXTENSIONS=<folder with manifest.json>` loads an unpacked extension; Google Chrome 137
and later ignores it. `doctor` shows both.

## Over MCP

`webindex mcp --browser` has the same actions as `webindex_browser_<name>`, in one session. `back`, `forward`
and `reload` are `webindex_browser_history`. Tools that change the page return a new snapshot. They are
refused with `--allow-remote` and `--public-only`.

Environment variables: `webindex browser --help` and the README.
