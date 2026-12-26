import { parentPort, workerData } from "node:worker_threads";
import { isAlias, isScalar, parseAllDocuments, visit } from "yaml";

// Runs in a dedicated minimal worker thread so parsing a large or hostile pnpm lockfile neither
// blocks the coordinator's event loop nor re-imports the full project-adapter dependency graph.
// Several yaml paths rescan earlier input, which is quadratic on crafted files. Its duplicate-key
// check and pretty errors are off: a Set per map finds duplicates with yaml's verdicts (and also
// rejects repeated .nan keys). Anchors, aliases and collection keys, which pnpm never writes, are
// rejected as unsupported before conversion.
if (typeof workerData?.pnpmLockfile === "string") {
  let reply: unknown = { rejected: "malformed" };
  try {
    const documents = [
      ...parseAllDocuments(workerData.pnpmLockfile, {
        uniqueKeys: false,
        prettyErrors: false,
        schema: "core",
      }),
    ];
    let rejected: "malformed" | "unsupported" | null =
      documents.length < 1 || documents.length > 2 || documents.some((item) => item.errors.length)
        ? "malformed"
        : null;
    const found = (verdict: "malformed" | "unsupported") => {
      rejected = verdict;
      return visit.BREAK;
    };
    for (const document of documents) {
      if (rejected) break;
      visit(document, {
        Node: (_, node) => (isAlias(node) || node.anchor ? found("unsupported") : undefined),
        Map(_, map) {
          if (map.anchor || !map.items.every(({ key }) => isScalar(key)))
            return found("unsupported");
          const keys = new Set(map.items.map(({ key }) => (isScalar(key) ? key.value : key)));
          if (keys.size < map.items.length) return found("malformed");
        },
      });
    }
    reply = rejected
      ? { rejected }
      : { documents: documents.map((document) => document.toJS({ maxAliasCount: 0 })) };
  } catch {
    // Malformed YAML or nesting deeper than the stack.
  }
  parentPort?.postMessage(reply);
}
