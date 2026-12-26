import { REPOSITORY_URL } from "@versionstead/contracts/application";

// Release notes come from GitHub as Markdown. This reads the subset GitHub's generated notes and the
// release workflow use (headings, bullet lists, paragraphs, **bold** and `code`) into plain parts that
// React renders as text: nothing from the release reaches the page as HTML.
export type NoteText = { kind: "text" | "strong" | "code"; text: string };
export type NoteBlock =
  | { kind: "heading"; text: NoteText[] }
  | { kind: "paragraph"; text: NoteText[] }
  | { kind: "list"; items: NoteText[][] };

// The desktop app opens no pull-request pages, so this repository's pull links read as `#N`.
const pullUrl = `${REPOSITORY_URL}/pull/`;

export function noteText(line: string): NoteText[] {
  // Capturing split: odd entries are the **bold** or `code` matches.
  return line
    .split(pullUrl)
    .map((part, index) => (index === 0 ? part : /^\d/.test(part) ? `#${part}` : pullUrl + part))
    .join("")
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

const groupTitles = ["Breaking changes", "New", "Improved", "Fixed", "Other changes"] as const;
const userFacing = new Map<string, (typeof groupTitles)[number]>([
  ["feat", "New"],
  ["perf", "Improved"],
  ["fix", "Fixed"],
]);
const maintenance = new Set(["build", "chore", "ci", "docs", "refactor", "style", "test"]);

export type ReleaseSummary = {
  /** What changed for someone who uses the app, from GitHub's generated pull-request list. */
  groups: { title: string; items: NoteText[][] }[];
  /** Sections written by hand, as written. */
  written: NoteBlock[];
  /** "Installing on …" sections: only for someone who downloads the package by hand. */
  install: NoteBlock[];
};

/**
 * The release notes as the update drawer shows them. Pull-request titles lose their commit prefix,
 * author and link, and maintenance work is left to the full notes on GitHub.
 */
export function releaseSummary(markdown: string): ReleaseSummary {
  const items = new Map<string, NoteText[][]>();
  const written: NoteBlock[] = [];
  const install: NoteBlock[] = [];
  const [intro, ...sections] = markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/^[ \t]*#{1,6}[ \t]+/m);
  written.push(...releaseNoteBlocks(intro!));
  for (const section of sections) {
    if (/^installing on /i.test(section)) install.push(...releaseNoteBlocks(`## ${section}`));
    else if (/^what.s changed/i.test(section)) {
      for (const [, entry] of section.matchAll(/^[ \t]*[*-][ \t]+(.+?)[ \t]*\r?$/gm)) {
        const title = entry!.replace(/(?:\s+by @\S+)?\s+in https:\/\/\S+$/, "");
        const [, type = "", breaking, rest] =
          /^([a-z]+)(?:\([^)]*\))?(!)?:\s+(.+)$/.exec(title) ?? [];
        if (maintenance.has(type) && !breaking) continue;
        const known = userFacing.has(type) || maintenance.has(type);
        const text = known || breaking ? rest! : title;
        const group = breaking ? "Breaking changes" : (userFacing.get(type) ?? "Other changes");
        const line = noteText(text.charAt(0).toUpperCase() + text.slice(1));
        items.set(group, [...(items.get(group) ?? []), line]);
      }
    } else if (!/^new contributors/i.test(section))
      written.push(...releaseNoteBlocks(`## ${section}`));
  }
  return {
    groups: groupTitles.flatMap((title) => {
      const list = items.get(title);
      return list ? [{ title, items: list }] : [];
    }),
    written,
    install,
  };
}
