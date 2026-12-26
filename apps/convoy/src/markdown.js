// Markdown as the app shows it: task details, docs, plans, skills and chat.
// GitHub's flavour, read by marked. The text comes from trackers and agents,
// so HTML in it is shown as text and only http(s) and mailto links are links.

import { Marked } from "marked";
import { escape } from "./ui.js";

const link = (href, label) => (/^(https?:|mailto:)/i.test(href) ? `<a href="${escape(href)}">${label}</a>` : `<span title="${escape(href)}">${label}</span>`);

const marked = new Marked({
  gfm: true,
  // Lines keep their breaks, as trackers and chats show them.
  breaks: true,
  renderer: {
    html: ({ text, block }) => {
      // A line break is all the HTML that is let through.
      const shown = escape(text.trimEnd()).replace(/&lt;br\s*\/?&gt;/gi, "<br>");
      return block ? `<p>${shown.replace(/\n/g, "<br>")}</p>` : shown;
    },
    link({ href, tokens }) {
      return link(href, this.parser.parseInline(tokens));
    },
    // The window loads no remote images, so an image is a link to itself.
    image: ({ href, text }) => link(href, escape(text || href)),
    code: ({ text }) => `<pre class="md-code"><code>${escape(text)}\n</code></pre>`,
    checkbox: ({ checked }) => `<span class="md-check">${checked ? "☑" : "☐"}</span> `,
    blockquote({ tokens }) {
      return `<blockquote class="md-quote">${this.parser.parse(tokens)}</blockquote>`;
    },
    hr: () => '<hr class="md-rule">',
    list(token) {
      const tag = token.ordered ? "ol" : "ul";
      const start = token.ordered && token.start !== 1 ? ` start="${Number(token.start)}"` : "";
      return `<${tag} class="md-list"${start}>${token.items.map((item) => this.listitem(item)).join("")}</${tag}>`;
    },
  },
});
const table = marked.defaults.renderer.table;
marked.use({ renderer: { table(token) { return `<div class="md-table">${table.call(this, token)}</div>`; } } });

export function markdown(text) {
  const source = String(text ?? "");
  try {
    return marked.parse(source);
  } catch {
    // Nesting too deep to read must not take the page down with it.
    return `<pre class="md-code"><code>${escape(source)}</code></pre>`;
  }
}
