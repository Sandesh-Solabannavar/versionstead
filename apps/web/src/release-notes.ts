// Release notes come from GitHub as Markdown. This reads the subset GitHub's generated notes and the
// release workflow use (headings, bullet lists, paragraphs, **bold** and `code`) into plain parts that
// React renders as text: nothing from the release reaches the page as HTML.
export type NoteText = { kind: "text" | "strong" | "code"; text: string };
export type NoteBlock =
  | { kind: "heading"; text: NoteText[] }
  | { kind: "paragraph"; text: NoteText[] }
  | { kind: "list"; items: NoteText[][] };

// The desktop app opens no pull-request pages, so this repository's pull links read as `#N`.
const pullUrl = /https:\/\/github\.com\/Sandesh-Solabannavar\/versionstead\/pull\/(\d+)/g;

export function noteText(line: string): NoteText[] {
  // Capturing split: odd entries are the **bold** or `code` matches.
  return line
    .replace(pullUrl, "#$1")
    .split(/(\*\*[^*]+\*\*|`[^`]+`)/)
    .flatMap((part, index): NoteText[] =>
      !part
        ? []
        : index % 2 === 0
          ? [{ kind: "text", text: part }]
          : part.startsWith("**")
            ? [{ kind: "strong", text: part.slice(2, -2) }]
            : [{ kind: "code", text: part.slice(1, -1) }],
    );
}

export function releaseNoteBlocks(markdown: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", text: noteText(paragraph.join(" ")) });
    paragraph = [];
  };
  for (const raw of markdown.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = /^[*-]\s+(.*)$/.exec(line);
    if (!line) flush();
    else if (heading) {
      flush();
      blocks.push({ kind: "heading", text: noteText(heading[1]!) });
    } else if (item) {
      flush();
      const last = blocks.at(-1);
      if (last?.kind === "list") last.items.push(noteText(item[1]!));
      else blocks.push({ kind: "list", items: [noteText(item[1]!)] });
    } else paragraph.push(line);
  }
  flush();
  return blocks;
}
