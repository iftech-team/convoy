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
and accent colours, so a rule built on tokens looks right in Convoy Light,
Paper, Nord and every other theme without any extra work.

### Colour

| Token | Use |
| --- | --- |
| `--bg` | The window and its panels |
| `--bg-subtle` | Sidebars, bars, wells one step below `--bg` |
| `--bg-sunken` | Inputs, code, inset areas |
| `--bg-hover` | Hover on a row or quiet control |
| `--bg-active` | Pressed, or the selected row |
| `--border` | The one border weight |
| `--border-strong` | Controls that need an edge: inputs, outlined buttons |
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

**Charts.** The Usage page keeps its own chart colours (`--series-*`,
`--heat-*`, `--viz-*`) in `usage.css`. They were checked for contrast against
both surfaces.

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
| `--text-3xl` | 24px | Greetings and big numbers |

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
and the tab bar. A token's name is its step: `--space-2-5` is 10px.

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
| `--radius-sm` | 6px | Buttons, inputs, menu items |
| `--radius` | 8px | Cards, menus, panes |
| `--radius-lg` | 10px | Larger cards and panels |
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
| `--z-flyout` | 30 | Slim sidebars opened by a search field |
| `--z-overlay` | 50 | The scrim and the dialog |
| `--z-toast` | 60 | Above a dialog, so its errors are seen |
| `--z-drag` | 1000 | Drag ghosts and tooltips |

**Motion**
- `--duration-fast` (120ms): hover and press.
- `--duration` (150ms): things that open or move.
- `--ease`: the curve for both.
- Animate only a change a person caused. The one exception is a task's road,
  whose step at work moves while its agent does.
- `prefers-reduced-motion` turns transitions off (in `app.css`).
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
| `modal({ title, hint, body, foot, wide })` | A dialog. One primary button, on the right. |
| `confirm({ title, body, confirmLabel, action, danger })` | The question before anything destructive. |
| `empty(icon, title, text)` | An empty state. It says what will appear and how to make it appear. |
| `toast(message, kind)` (`state.js`) | A passing message. `error` stays longer, is announced, and names the way out. |

**States.** A session's state is a `dot--<tone>` beside its name, or a
`state--<tone>` pill where there is room for a label. The tones come from
`sessionTone()` in `session-state.js`, the one vocabulary every view uses.

## Rules

1. **One accent action per screen.** Use `primary` for it and outlined or
   `quiet` buttons for the rest.
2. **One control per action.** Don't put a second button for the same thing
   on the same screen. New session is the terminal button in the top bar;
   New task is the primary button.
3. **Say a thing once.** If the tab shows a session's agent and state, the
   session bar doesn't repeat them.
4. **Keep the tab bar and the top bar's controls.** Don't hide them to make
   room: shorten labels with container queries instead.
5. **Destructive actions ask first.** Use `confirm()` with `danger-solid`,
   and say what is kept.
6. **Readable text.** Text that must be read is `--text` or `--text-muted`.
   Coloured text uses an `-text` token.
7. **Everything works from the keyboard.** Controls are real `<button>`s,
   focus is visible, and lists such as tabs and the heatmap move with the
   arrow keys.
8. **Light changes.** Restyle in small steps on these tokens. Don't reskin
   the app.

## Changing the system

- **Add a token** to `tokens.css` (and to its dark block if it is a colour),
  then to this file. Add it only when an existing one does not fit.
- **If a value truly can't be a token**, such as a layout offset that must
  match another element, end its line with a comment that says why:
  `/* ds-allow: … */`.
- **Run the guard:**
  `npm run test:unit` (or `node --test test/unit/design-tokens.test.mjs`).
