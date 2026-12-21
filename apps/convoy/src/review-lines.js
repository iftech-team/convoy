// The rules of line comments, with nothing to draw: which file and line
// each line of a diff is, the comment a pick makes, and the message the
// agent gets. Kept apart so they are tested without a window.

/// Each line of a unified diff with the file it belongs to and its number:
/// the new side's for added and unchanged lines, the old side's for removed
/// ones. Headers and hunk lines have no number and cannot be commented.
export function annotate(text, fallbackPath = "") {
  let path = fallbackPath;
  let oldLine = 0;
  let newLine = 0;
  return text.split("\n").map((line) => {
    if (line.startsWith("diff --git ")) {
      const match = line.match(/ b\/(.+)$/);
      if (match) path = match[1];
      return { kind: "head", text: line };
    }
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/^b\//, "");
      if (name !== "/dev/null") path = name;
      return { kind: "head", text: line };
    }
    if (line.startsWith("--- ") || line.startsWith("index ") || /^(new|deleted) file mode|^similarity|^rename (from|to)/.test(line)) {
      return { kind: "head", text: line };
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      return { kind: "hunk", text: line };
    }
    if (line.startsWith("+")) return { kind: "add", text: line, path, line: newLine++ };
    if (line.startsWith("-")) return { kind: "del", text: line, path, line: oldLine++ };
    if (line.startsWith("\\")) return { kind: "head", text: line };
    if (!oldLine && !newLine) return { kind: "head", text: line };
    oldLine++;
    return { kind: "", text: line, path, line: newLine++ };
  });
}

/// A plain file's lines, numbered from one.
export function annotateFile(text, path) {
  return text.split("\n").map((line, index) => ({ kind: "", text: line, path, line: index + 1 }));
}

/// The comment a pick makes: where, the lines it covers, what was said.
export function commentFrom(lines, from, to, body) {
  const [start, end] = from <= to ? [from, to] : [to, from];
  const picked = lines.slice(start, end + 1).filter((line) => line.path && line.line);
  if (!picked.length || !body.trim()) return null;
  const path = picked[0].path;
  const same = picked.filter((line) => line.path === path);
  const numbers = same.map((line) => line.line);
  const low = Math.min(...numbers);
  const high = Math.max(...numbers);
  return {
    path,
    start: low,
    end: high,
    snippet: same.slice(0, 30).map((line) => line.text).join("\n"),
    body: body.trim(),
  };
}

const place = (comment) => `${comment.path}:${comment.start}${comment.end !== comment.start ? `-${comment.end}` : ""}`;

/// What the agent is sent: every comment with its place and the lines.
export function commentsMessage(comments) {
  const parts = comments.map(
    (comment, index) => `${index + 1}. \`${place(comment)}\`\n\n\`\`\`\n${comment.snippet}\n\`\`\`\n\n${comment.body}`,
  );
  return `Review comments on your changes:\n\n${parts.join("\n\n")}\n\nAddress each comment, then say briefly what you changed for each.`;
}
