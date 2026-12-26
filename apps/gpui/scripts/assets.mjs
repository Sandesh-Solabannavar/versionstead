// Writes the interface's icons as SVG files and the Rust tables that embed them, from the packages
// and marks the web interface uses. Run it with Node 24 after changing the list or a source.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { toolMarks } from "../../web/src/components/tool-marks.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const web = join(root, "../web");
const lucide =
  `app-window arrow-down arrow-left arrow-right arrow-up circle-arrow-up arrow-up-right ban bell book
bot box calendar-clock check chevron-down chevron-right chevrons-left-right-ellipsis circle circle-alert circle-check
circle-dashed clock cloud code coffee copy cpu database download ellipsis external-link file-down flask-conical folder
folder-cog folder-plus folder-tree gamepad-2 git-branch git-compare-arrows globe hammer heart info keyboard laptop layers link-2
loader-circle lock-keyhole log-in minus monitor moon octagon-alert octagon-x package paintbrush palette panel-left panels-top-left
pencil play plus refresh-cw rocket rotate-ccw search server settings-2 shield shield-alert shield-check smartphone sun
terminal timer trash-2 triangle-alert wrench x zap`.split(/\s+/);
/** Drawn heavier where the web interface sets \`stroke-width: 2.5\` (the scan timeline's marks). */
const heavy = [
  "check",
  "minus",
  "x",
  "ban",
  "loader-circle",
  "refresh-cw",
  "circle",
  "ellipsis",
  "triangle-alert",
];

const files = new Map();
const svg = (viewBox, body, attributes = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"${attributes}>${body}</svg>\n`;
for (const name of lucide) {
  // Lucide keeps a renamed icon's old file as an alias of the new one.
  const file = (icon) => join(web, `node_modules/lucide-react/dist/esm/icons/${icon}.mjs`);
  const alias = /export \{ default \} from '\.\/(.+)\.mjs'/.exec(readFileSync(file(name), "utf8"));
  const { __iconData } = await import(pathToFileURL(file(alias?.[1] ?? name)));
  const body = __iconData.node
    .map(
      ([tag, { key: _key, ...rest }]) =>
        `<${tag} ${Object.entries(rest)
          .map(([k, v]) => `${k}="${v}"`)
          .join(" ")}/>`,
    )
    .join("");
  const draw = (width) =>
    svg(
      "0 0 24 24",
      body,
      ` fill="none" stroke="#000" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"`,
    );
  files.set(`icons/${name}.svg`, draw(2));
  if (heavy.includes(name)) files.set(`icons/${name}-heavy.svg`, draw(2.5));
}

// The brand marks written as JSX: attribute names become SVG's, and currentColor a mask colour.
const jsx = (file, name) => {
  const source = readFileSync(join(web, "src/components", file), "utf8");
  const from = source.indexOf(`const ${name}`);
  const start = source.indexOf("<svg", from);
  const text = source.slice(start, source.indexOf("</svg>", start) + 6);
  return text
    .replace("<svg {...props}", '<svg xmlns="http://www.w3.org/2000/svg"')
    .replace("<svg viewBox", '<svg xmlns="http://www.w3.org/2000/svg" viewBox')
    .replace(' aria-hidden="true" {...props}', "")
    .replace(/=\{`url\(#\$\{(\w+)\}\)`\}/g, '="url(#$1)"')
    .replace(/id=\{(\w+)\}/g, 'id="$1"')
    .replace(/(stop|stroke)([A-Z])/g, (_, word, letter) => `${word}-${letter.toLowerCase()}`)
    .replace(/fillRule/g, "fill-rule")
    .replace(/clipRule/g, "clip-rule")
    .replace(/fill=\{monochrome \? "currentColor" : ("#[0-9A-F]+")\}/g, "fill=$1")
    .replace(/currentColor/g, "#000")
    .replace(/\s+/g, " ")
    .concat("\n");
};
files.set("brand/claude.svg", jsx("tool-icons.tsx", "ClaudeIcon"));
files.set("brand/openai.svg", jsx("tool-icons.tsx", "OpenAiIcon"));
files.set("brand/antigravity.svg", jsx("tool-icons.tsx", "AntigravityIcon"));
files.set("brand/git.svg", jsx("source-control-icons.tsx", "GitIcon"));
files.set("brand/github.svg", jsx("source-control-icons.tsx", "GitHubIcon"));
files.set("brand/gitlab.svg", jsx("source-control-icons.tsx", "GitLabIcon"));
files.set("brand/azure-devops.svg", jsx("source-control-icons.tsx", "AzureDevOpsIcon"));
files.set("brand/bitbucket.svg", jsx("source-control-icons.tsx", "BitbucketIcon"));
files.set("brand/forgejo.svg", jsx("source-control-icons.tsx", "ForgejoIcon"));
files.set(
  "brand/logo-tile.svg",
  svg("0 0 32 32", '<rect x="3" y="3" width="26" height="26" rx="6"/>'),
);
files.set(
  "brand/logo-check.svg",
  svg(
    "0 0 32 32",
    '<path d="M9 10 16 23 23 10" fill="none" stroke="#000" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>',
  ),
);
const slug = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
for (const { title, path } of toolMarks)
  files.set(`marks/${slug(title)}.svg`, svg("0 0 24 24", `<path d="${path}"/>`));

const assets = join(root, "app/assets");
rmSync(assets, { recursive: true, force: true });
for (const folder of ["icons", "brand", "marks"])
  mkdirSync(join(assets, folder), { recursive: true });
for (const [name, text] of files) writeFileSync(join(assets, name), text);
const names = [...files.keys()].sort();
writeFileSync(
  join(root, "app/src/assets.rs"),
  `// Generated by scripts/assets.mjs; do not edit.
#![cfg_attr(rustfmt, rustfmt_skip)]

/// Every embedded icon by its asset path.
pub const FILES: &[(&str, &[u8])] = &[
${names.map((name) => `    ("${name}", include_bytes!("../assets/${name}")),`).join("\n")}
];

/// A package's own mark: its npm packages by exact name, the brand colour and the asset path.
pub const TOOL_MARKS: &[(&[&str], &str, &str)] = &[
${toolMarks.map(({ title, color, packages }) => `    (&[${packages.map((name) => `"${name}"`).join(", ")}], "${color}", "marks/${slug(title)}.svg"),`).join("\n")}
];
`,
);
console.log(`${names.length} assets`);
