// OSC 52: a program in a terminal puts text on the clipboard.
//
// Claude Code copies a selection this way when it runs over ssh, and so do
// tmux and vim when told to. The request is `Pc;Pd`: the selections to set,
// then the text in base64. A request to read the clipboard back ("?") is not
// answered: a program reading what was copied elsewhere is the risk OSC 52 is
// known for.

/// The text an OSC 52 request puts on the clipboard, or null when it asks for
/// anything else: another selection, the clipboard's contents, or nothing.
export function clipboardText(data) {
  const split = data.indexOf(";");
  if (split < 0) return null;
  const targets = data.slice(0, split);
  const payload = data.slice(split + 1);
  // c is the clipboard, and naming none means it too. p and s are the primary
  // selection and its kin, which Convoy does not set.
  if (targets && !targets.includes("c")) return null;
  if (!payload || payload === "?") return null;
  try {
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
