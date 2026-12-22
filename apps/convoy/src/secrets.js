// API keys pasted into a message: what goes to an agent goes to its
// provider and stays in the conversation, so a key is warned about before
// it is sent. The same shapes as convoy-core's secrets module.

const SHAPES = [
  ["Anthropic API key", "sk-ant-", 30],
  ["OpenAI API key", "sk-proj-", 30],
  ["OpenAI API key", "sk-", 40],
  ["GitHub token", "ghp_", 30],
  ["GitHub token", "github_pat_", 40],
  ["GitHub token", "gho_", 30],
  ["GitLab token", "glpat-", 20],
  ["Slack token", "xoxb-", 20],
  ["Slack token", "xoxp-", 20],
  ["AWS access key", "AKIA", 16],
  ["Google API key", "AIza", 35],
  ["Stripe key", "sk_live_", 20],
  ["Linear API key", "lin_api_", 30],
  ["npm token", "npm_", 30],
];

const keyChar = (c) => /[A-Za-z0-9_-]/.test(c);

/// The keys in a text, by shape: [{ kind, start, end }], in order.
export function findKeys(text) {
  const found = [];
  for (const [kind, prefix, least] of SHAPES) {
    let from = 0;
    for (;;) {
      const start = text.indexOf(prefix, from);
      if (start < 0) break;
      let end = start + prefix.length;
      while (end < text.length && keyChar(text[end])) end++;
      const boundary = start === 0 || !keyChar(text[start - 1]);
      const overlaps = found.some((f) => start < f.end && f.start < end);
      if (boundary && end - start - prefix.length >= least && !overlaps) found.push({ kind, start, end });
      from = Math.max(end, start + prefix.length);
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/// The text with each key replaced by a placeholder naming it.
export function withoutKeys(text) {
  let out = text;
  for (const { kind, start, end } of findKeys(text).reverse()) out = `${out.slice(0, start)}[${kind} removed]${out.slice(end)}`;
  return out;
}
