# Convoy design system

Convoy should feel calm. Almost nothing on a screen competes for attention
except the accent, and the accent marks the one action that screen is for.
This file is the system that keeps it that way:

- the **tokens**, in `src/styles/tokens.css`;
- the **components**, in `src/ui.js`;
- the **rules** that decide between them.

`test/unit/design-tokens.test.mjs` fails when a stylesheet types a value by
hand instead of using a token, or uses a token that does not exist.

## Tokens

Every size, space, corner, shadow, layer, timing and colour in the
stylesheets is a token. A theme (`src/themes.js`) replaces the surface, text
and accent colours, so a rule built on tokens looks right in Linear Dark,
Paper, Nord and every other theme without any extra work.

### Colour

The default pair is **Linear Light** and **Linear Dark**: Linear's own greys
and its one indigo, `#5e6ad2`. The sidebar recedes, the page is a step up, and
cards and menus one more; borders do the rest, not shadows.

| | Dark | Light |
| --- | --- | --- |
| Sidebar, page, cards | `#08090a`, `#0f1011`, `#141516` | `#f4f4f4`, `#ffffff`, `#f8f8f8` |
| Hover, selected | `#1c1c1f`, `#232326` | `#eeedef`, `#e9e8ea` |
| Border, strong, field | `#23252a`, `#34343a`, `#6b6f76` | `#e9e8ea`, `#dcdbdd`, `#86848d` |
| Text, muted, faint | `#f7f8f8`, `#a4a5aa`, `#8a8f98` | `#282a30`, `#5e5e5f`, `#696871` |
| Accent, accent text | `#5e6ad2`, `#828fff` | `#5e6ad2`, `#4f5bc4` |

These values stand in `themes.js`, in `tokens.css` (what shows before a script
has run) and, for the dark page, in `src-tauri/src/lib.rs`.
`test/unit/themes.test.mjs` fails when they differ, or when text falls under
4.5:1, or a mark or a field's edge under 3:1, on any surface.

| Token | Use |
| --- | --- |
| `--bg` | The window and its panels |
| `--bg-sidebar` | The sidebar and the column of open sessions |
| `--bg-subtle` | Cards, menus, bars: one step from `--bg` |
| `--bg-sunken` | Code, output, inset areas |
| `--bg-hover` | Hover on a row or quiet control |
| `--bg-active` | Pressed, or the selected row |
| `--border` | The one border weight |
| `--border-strong` | Outlined buttons, menus, dialogs |
| `--border-field` | What is known by its edge: fields, switches, checkboxes, hollow marks |
| `--text` | Body text and titles |
| `--text-muted` | Secondary text that still has to be read: notes, meta |
| `--text-faint` | Placeholders and decoration only; never text someone must read |
| `--accent` | The primary action, selection, focus |
| `--accent-hover` | Hover on the primary action |
| `--accent-active` | Pressed primary action |
| `--accent-soft` | Selected backgrounds |
| `--accent-soft-hover` | Hover on a selected background |
| `--accent-text` | Accent-coloured text and links |
| `--accent-ring` | Focus ring colour |
| `--on-accent` | Text and marks on the accent or on a solid state colour |
| `--scrim` | Behind a dialog |
| `--qr-light` | A QR code's light modules, white in every theme |

**Session and task states.** Each state has three tokens:

- `--state-<name>`: the solid colour, for dots and bars;
- `--state-<name>-soft`: a background tint;
- `--state-<name>-text`: text on that tint.

The states are `idle`, `running`, `review`, `open`, `testing`, `done` and
`failed`.

- **Text uses the `-text` token.** The solid colour is too light to read as
  text.
- **Never colour alone.** A state always has a label or an icon as well.
- **Apart for everyone.** The hues are Linear's (blue, yellow, indigo, teal,
  green, red), moved in lightness until any two stay apart in the three kinds
  of colour blindness. The same test holds that, so check a new value there.
- `--state-failed-solid` is the fill under a danger button's white text.

**Charts.** The Usage page keeps its own chart colours (`--series-*`,
`--heat-*`, `--viz-*`) in `usage.css`: indigo, orange and green for the agents,
and steps of the indigo for the heatmap. They were checked for contrast and
colour blindness on both default surfaces.

### Type

| Token | Size | Use |
| --- | --- | --- |
| `--text-xs` | 11px | Meta, counts, shortcut hints |
| `--text-sm` | 12px | Secondary text, notes, table cells |
| `--text-base` | 13px | Body text and controls |
| `--text-md` | 14px | Prominent text: row titles, inputs that matter |
| `--text-lg` | 16px | Small titles: empty states, the sidebar name |
| `--text-xl` | 18px | Dialog and section titles |
| `--text-2xl` | 20px | Page titles |
| `--text-3xl` | 24px | Big numbers |
| `--text-4xl` | 28px | The question on the start page |

Weights:

- `--weight-normal` (400): body text.
- `--weight-medium` (500): labels and row titles.
- `--weight-semibold` (600): titles and emphasis.
- `--weight-bold` (700): numbers that are the point of a tile.

Families:

- `--font`: the interface.
- `--font-mono`: code, paths, branches and terminals.

### Space

The steps are 4px, with 2px half steps for dense parts such as rows, chips
and menus. A token's name is its step: `--space-2-5` is 10px.

| Token | | Token | | Token | |
| --- | --- | --- | --- | --- | --- |
| `--space-0-5` | 2px | `--space-3` | 12px | `--space-7` | 28px |
| `--space-1` | 4px | `--space-3-5` | 14px | `--space-8` | 32px |
| `--space-1-5` | 6px | `--space-4` | 16px | `--space-9` | 36px |
| `--space-2` | 8px | `--space-5` | 20px | `--space-10` | 40px |
| `--space-2-5` | 10px | `--space-6` | 24px | `--space-12`, `-14`, `-16` | 48, 56, 64px |

- **Padding, margin and gap always use a token.** The exceptions are `0` and
  a 1px hairline nudge.
- **Negative values:** write `calc(var(--space-1) * -1)`.
- **Inner gaps are smaller than outer ones.** Items in a group sit closer
  together than the groups do.

### Corners

| Token | Size | Use |
| --- | --- | --- |
| `--radius-2xs` | 2px | Bars, meters, tiny marks |
| `--radius-xs` | 4px | Inline code, small chips, checkboxes |
| `--radius-sm` | 7px | Buttons, inputs, menu items |
| `--radius` | 8px | Rows and small cards |
| `--radius-md` | 10px | Cards, boxes, panes |
| `--radius-lg` | 11px | Menus |
| `--radius-xl` | 14px | Dialogs, icon tiles |
| `--radius-2xl` | 18px | Large icon tiles in empty states |
| `--radius-pill` | 999px | Pills, toggles, badges |

A control inside a card takes a smaller corner than the card, so the curves
stay concentric. Use `50%` for a circle.

### Depth, layers and motion

**Shadows**
- `--shadow-sm`, `--shadow` and `--shadow-lg`: resting depth, from a raised
  control up to a menu.
- `--shadow-overlay`: something dragged or floating.
- `--focus-ring`: keyboard focus on a field or a custom control. Buttons and
  links get the global `:focus-visible` outline in `--accent`.

**Layers**, lowest first:

| Token | Value | Use |
| --- | --- | --- |
| `--z-raised` | 1 | |
| `--z-sticky` | 2 | |
| `--z-flyout` | 30 | The sidebar over a narrow window; the slim tab column, widened |
| `--z-overlay` | 50 | The scrim and the dialog |
| `--z-toast` | 60 | Above a dialog, so its errors are seen |
| `--z-drag` | 1000 | Drag ghosts and tooltips |

**Motion**
- `--duration-fast` (120ms): hover and press.
- `--duration` (150ms): things that open or move.
- `--ease`: the curve for both; `--ease-out` for what enters or leaves,
  `--ease-drawer` for the sidebar and the tool panel.
- Animate `transform` and `opacity`. The sidebar is the one exception: the page
  beside it reflows as it opens, so its header and buttons move instead of
  jumping.
- A render replaces the markup, so what must ease across one goes through
  `src/motion.js`: menus grow out of what was pressed, what closes fades, a
  page and the tool panel come in, a switch slides from where it was, a task's
  sessions in the sidebar are uncovered while the rows below make room.
- What a key does shows at once: the palette, the tabs, a page opened by its
  shortcut. ⌘B is the exception, because the whole window moves.
- So does the start page, however it is opened: it is typed into right away.
- Buttons shrink to 0.97 while pressed.
- Animate only a change a person caused. The one exception is a task's road,
  whose step at work moves while its agent does.
- `prefers-reduced-motion` leaves short fades and takes movement away (in
  `app.css` and `motion.js`).
- A state change must never be shown by motion alone.

## Components

Build with `src/ui.js` before writing new markup.

| Helper | What it makes |
| --- | --- |
| `button({ label, icon, action, kind, title, disabled, data })` | Every button. `kind`: none (outlined), `primary`, `quiet`, `icon`, `danger`, `danger-solid`. An icon-only button needs a `title`; it becomes its accessible name. |
| `field(label, control, note, term)` | A labelled control with its note; `term` adds a glossary hint. |
| `textInput`, `textArea` | Text fields, already wired to `field`. |
| `choice(key, options, selected)` | A list of options with marks. |
| `segmented(key, options, selected)` | Two to four exclusive options in a row. |
| `toggle(key, on, label)` | A switch for a setting that applies at once. |
| `setting(title, note, control)`, `group(label, rows)` | Settings rows and their boxes. |
| `menuItem(icon, label, attributes, { end, on, note, danger })` | Every row of every menu: `end` is its shortcut or value, `on` its tick, `note` a second line. |
| `modal({ title, hint, body, foot, wide })` | A dialog. One primary button, on the right. `modalHead` is its title and close. |
| `bigWindow({ title, action, nav, body })` | A window over the app with its sections on the left: the settings, a project's settings. |
| `confirm({ title, body, confirmLabel, action, danger })` | The question before anything destructive. |
| `empty(icon, title, text)` | An empty state. It says what will appear and how to make it appear. |
| `toast(message, kind)` (`state.js`) | A passing message. `error` stays longer, is announced, and names the way out. |

**Scrolling.** Nothing draws a scrollbar, the terminal included (one rule at the
top of `app.css`): a list that goes on is cut mid-row by its edge. A menu never
leaves the window: `anchorStyle()` places it and, where it opens upwards, says
how much room there is; a longer one scrolls inside.

**Lists.** `.line-row` is a line of a list with a rule under it (sessions,
documents, automations); `.line-item` is that line where it also has buttons of
its own. A list with nothing in it says so in one `.none` line.

**The board.** A task's phases side by side (`board()` in
`src/views-planning.js`): quiet `--bg-sunken` columns with no outline, each the
height of the page and with a scroll of its own; the head is the phase's icon,
name and count. An empty column stays empty. A card holds only what its task
has: the tracker's key, project and priority, the title, then who does what. A
card that only waits its turn, or is done, shows its agent's logo beside the
title instead. Hide done folds Done to a narrow column that still takes a card
and opens on a press. The arrow keys move between cards; a card dragged to the
edge scrolls the board. The agents' dashboard uses the same columns.

**Who does what.** `agentLine(task, phase)` is the one line on a task's work:
the agent's logo with a dot for its state, a sentence ("Codex is reviewing"),
and the time, which counts only while it works. The card, the list, the sidebar
and the task's page all draw it; Home and the dashboard set its parts
(`agentMark`, `phaseLine`, `workTime`) in their own rows. The words come from
`src/phase.js` with `{agent}` in them, so a new step is named there and
nowhere else. Waiting for you is `--state-review-text`, a stop is
`--state-failed-text`, and work stays muted.

**Icons.** Filled Solar icons (Solar Bold), by name from `src/solar.js` through
`icons` in `src/icons.js`. No other set, and no outlined ones beside them, but
for the arrows back and forward, which are plain lines. They are
`currentColor`; agents keep their own logos.

**Toasts** come in under the bar, in the middle, and leave the way they came. Over a dialog or a window they
move to the bottom, so they never cover its title.

**Writing to an agent** is one box everywhere (`src/composer.js`): the text, and
under it what goes with it, the model, the permission and Send. The start page
adds a row above it: project, task, branch, working copy, chat or terminal.
With a task chosen the session starts as its next step, and what the
task decides itself (branch, copy, skills) is not asked. What does not fit is
cut short, never wrapped, and Send always stays.

**States.** A session's state is a `dot--<tone>` beside its name, or a
`state--<tone>` pill where there is room for a label. The tones come from
`sessionTone()` in `session-state.js`, the one vocabulary every view uses.

## Rules

1. **One accent action per screen.** Use `primary` for it and outlined or
   `quiet` buttons for the rest.
2. **One control per action.** Don't put a second button for the same thing
   on the same screen. New session is the plus beside the project in the
   sidebar; a section's own action (New task, New spec) is the primary button
   on the project's row.
3. **Say a thing once.** The sidebar shows a session's state, so the session's
   bar doesn't repeat it, and a page has no title when its section is already
   selected above it.
4. **The frame holds what works everywhere.** See "The frame" below. A button
   that needs a session, or one page, belongs to that session or page. When
   room runs out the project's name goes first, then the action's label; the
   sections always show whole.
5. **Destructive actions ask first.** Use `confirm()` with `danger-solid`,
   and say what is kept.
6. **Readable text.** Text that must be read is `--text` or `--text-muted`.
   Coloured text uses an `-text` token.
7. **Everything works from the keyboard.** Controls are real `<button>`s,
   focus is visible, and lists such as tabs, the board and the heatmap move
   with the arrow keys.
8. **Quiet notices.** What waits for a person is a dot and a word in its row,
   and a small dot on the projects' arrow when it is in another project, or on
   the sidebar's button while the list is hidden. No coloured bars.
9. **Light changes.** Restyle in small steps on these tokens. Don't reskin
   the app.

## Two modes

Settings → General → Way of working switches how the window is laid out. The
mode is kept per machine (`convoy.mode`), and **Focus** is the default.

- **Focus** works in one project at a time, or lists all of them. It is "The
  frame" below.
- **Operator** keeps every project and every open session on screen,
  whichever is open. It changes the frame alone: pages, sessions, panes, tools
  and shortcuts are the same.

What Operator puts elsewhere:

| Part | Holds |
| --- | --- |
| Sidebar | The projects and no sessions: each row has the project's count of sessions, a dot while an agent works, or how many wait. A folded folder or group says how many wait inside it. The arrow by "Projects" has the list's options, the plus adds a project. The foot has Settings alone. |
| Sidebar's side | Left or right (`sidebar_side`). The column of open sessions always takes the other side, and the window's buttons stay at the top left, over whichever is there. |
| Column | The open sessions of every project under its name. Choosing a project, by a click or ⌘P, never narrows it. A session that waits says so in place of its number. |
| Bottom line | Limits, the accounts new sessions use, how many sessions wait, how many run, and keep awake. It has these because the sidebar's foot does not. One waiting session is opened by a press, several open the "Needs you" list. In a narrow window the accounts go first; who waits and what runs always stay. |
| Home | Always of every project. |

Switching closes nothing: the open session, the tabs and the panes stay. Focus
goes back to the project it was left on, or to all of them. `state.operator`
says which mode it is; while it is on `state.allProjects` is always true, so
what asks for "all projects" needs no case of its own.

## The frame

| Part | Holds |
| --- | --- |
| Top left | Hide, back, forward, and under "All projects" Home, over every project. One row that belongs to the window: over the sidebar, and over the page's bar while the sidebar is hidden; beside a slim tab column the first button is in the corner above the column. It is never drawn twice. |
| Sidebar, top | Search, at its end. Nowhere else: with the sidebar hidden it is ⌘K. The projects alone, in large rows with their icons and colours, are ⌘P. In Focus the sidebar is always on the left. |
| Sidebar, project | The project's name, which opens its page, the arrow to the list ("All projects", which is where a window starts, every project, project settings, Open folder) and New session. All projects have no page, so there the name opens the list too. |
| Sidebar, list | The project's sessions by day, pinned ones first; under "All projects", by project, every one of them: its name opens its page. A task's sessions are together under its name, each by its step (Build, Review); a press on the name folds them. While its agent works or waits, the task has its line on who does what under the name. |
| Sidebar, foot | Limits (with accounts, keep awake and usage behind it) and Settings. A server's name or a new version adds a line. |
| A task's bar | Only the way back. Its title and actions are on the page, once. |
| Project's row | Its name, its sections (Home first: what waits, works and comes next in this project alone), and the open section's one action. |
| Session's bar | The project, the session's menu, its panes, its tools. A stopped session says so, with Resume, in a line under the bar. |
| Tool panel | On the right of a session. Every tool (changes, terminal, browser, files, helpers…) opens as a tab of its own; with no tab open it lists them. A browser page is one tab. |

There is no tab strip, and in Focus no status bar. Open sessions can have a column of
their own (Settings → General): with a project chosen that project's and the
pinned ones, under "All projects" every one. Slim, it starts right under the page's bar, 44px
high on every page then, on either side: widened under the pointer it covers a part of the page, never a bar's
buttons or the window's.

A new session is in the project it was asked for, or the one on screen: a
project's page, its task or its session names it even with the sidebar on all
projects. With none on screen, the choice is left open.

## Changing the system

- **Add a token** to `tokens.css` (and to both its dark blocks if it is a colour),
  then to this file. Add it only when an existing one does not fit.
- **If a value truly can't be a token**, such as a layout offset that must
  match another element, end its line with a comment that says why:
  `/* ds-allow: … */`.
- **Run the guard:**
  `npm run test:unit` (or `node --test test/unit/design-tokens.test.mjs`).
