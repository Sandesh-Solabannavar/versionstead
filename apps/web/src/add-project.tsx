import { useEffect, useEffectEvent, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight, FolderPlus, FolderTree, Link2, Search } from "lucide-react";
import type { ProviderKind, ProviderSlot } from "@versionstead/contracts/application";
import { decodeProject, type Project } from "@versionstead/contracts/monitoring";
import { useApplication } from "./application";
import { useMonitoring } from "./monitoring";
import { actionKeys } from "./monitoring-actions";
import { Button, Dialog, hasOpenModal, Input, useFailure } from "./ui";
import { GitHubIcon, GitLabIcon } from "./components/source-control-icons";
import { RepositorySelection } from "./repository-picker";
import { FolderField, MaintenanceIntent, ParentFolderForm } from "./parent-folder";
import { repositoryLocation } from "./project-sources";

type Source = "sources" | "local" | "parent" | "url" | ProviderKind;

/**
 * Desktop only: calls `dropped` with the path of a folder dropped anywhere on the window. A browser
 * cannot learn that path, so there the drop is left alone.
 */
export function useDroppedFolder(dropped: (path: string) => void) {
  const handle = useEffectEvent((event: DragEvent) => {
    const pathForFile = window.versionstead?.pathForFile;
    if (!pathForFile || !event.dataTransfer?.types.includes("Files")) return;
    // Taking the dragover is what makes the window a drop target; taking the drop keeps the
    // window from trying to open the folder as a page.
    event.preventDefault();
    if (event.type !== "drop" || hasOpenModal()) return;
    const file = event.dataTransfer.files[0];
    const path = file ? pathForFile(file) : "";
    if (path) dropped(path);
  });
  useEffect(() => {
    window.addEventListener("dragover", handle);
    window.addEventListener("drop", handle);
    return () => {
      window.removeEventListener("dragover", handle);
      window.removeEventListener("drop", handle);
    };
  }, []);
}

export function AddProjectDialog({
  close,
  added,
  initialSource,
  initialSlot,
  initialPath,
}: {
  close: () => void;
  added: (id: string) => void;
  initialSource?: ProviderKind;
  /** With `initialSource`: the provider's second account. */
  initialSlot?: ProviderSlot;
  /** A folder the owner already pointed at: the dialog opens on the folder form with it filled in. */
  initialPath?: string;
}) {
  const { snapshot: app } = useApplication();
  const { connection, pending } = useMonitoring();
  const navigate = useNavigate();
  // Adding a project, from a folder or a repository, is one action with one key.
  const adding = pending.has(actionKeys.addProject);
  const [source, setSource] = useState<Source>(
    initialPath ? "local" : (initialSource ?? "sources"),
  );
  // Which account of the chosen provider: its second one, or the first when absent.
  const [slot, setSlot] = useState<ProviderSlot>(initialSlot);
  const [query, setQuery] = useState("");
  const [url, setUrl] = useState("");
  const [repositoryName, setRepositoryName] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const back = () => {
    setSource("sources");
    setSlot(undefined);
    setRepositoryName(undefined);
    setError(null);
    setQuery("");
  };
  const setup = () => {
    close();
    void navigate({ to: "/settings/source-control" });
  };
  const disabled = connection !== "connected";
  // The first account of each provider always has a row; a second one only while it is connected.
  const providers = (["github", "gitlab"] as const)
    .flatMap((kind) => [
      { kind, slot: undefined },
      ...(app?.providers.some((p) => p.kind === kind && p.slot)
        ? [{ kind, slot: 2 as const }]
        : []),
    ])
    .map(({ kind, slot: account }) => {
      const provider = app?.providers.find((p) => p.kind === kind && p.slot === account);
      return {
        kind,
        slot: account,
        name: kind === "github" ? "GitHub" : "GitLab",
        icon: kind === "github" ? <GitHubIcon /> : <GitLabIcon />,
        ready: !!provider?.account && provider.enabled && !provider.error,
      };
    })
    .sort((a, b) => Number(b.ready) - Number(a.ready));
  const title =
    source === "local"
      ? "Select a project folder"
      : source === "parent"
        ? "Add several projects"
        : source === "github" || source === "gitlab"
          ? `Select ${source === "github" ? "GitHub" : "GitLab"} repositories`
          : source === "url"
            ? "Add from Git URL"
            : "Add project";
  return (
    // Closing mid-request would lose its error, so the dialog stays until the request settles.
    <Dialog title={title} onClose={close} dismissible={!adding}>
      {source === "sources" ? (
        <div className="project-source-picker">
          <div className="repository-search">
            <Search size={16} aria-hidden />
            <Input
              autoFocus
              aria-label="Search project sources"
              placeholder="Search project sources…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "Enter") {
                  const first = event.currentTarget
                    .closest(".project-source-picker")
                    ?.querySelector<HTMLButtonElement>(
                      ".project-source-option button:not(:disabled)",
                    );
                  if (first) {
                    event.preventDefault();
                    first.focus();
                    if (event.key === "Enter") first.click();
                  }
                }
              }}
            />
          </div>
          <p className="project-picker-group-label">Sources</p>
          <div
            className="project-source-list"
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              const items = [
                ...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
              ];
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              if (index < 0) return;
              event.preventDefault();
              items[
                (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
              ]?.focus();
            }}
          >
            {"local folder".includes(query.toLowerCase()) && (
              <div className="project-source-option">
                <Button variant="ghost" disabled={disabled} onClick={() => setSource("local")}>
                  <FolderPlus aria-hidden />
                  <span>
                    <strong>Local folder</strong>
                    <span className="table-subtext">Browse a folder on this PC</span>
                  </span>
                  <ChevronRight size={14} aria-hidden />
                </Button>
              </div>
            )}
            {"several projects parent folder".includes(query.toLowerCase()) && (
              <div className="project-source-option">
                <Button variant="ghost" disabled={disabled} onClick={() => setSource("parent")}>
                  <FolderTree aria-hidden />
                  <span>
                    <strong>Several projects</strong>
                    <span className="table-subtext">
                      Choose from the projects inside one folder on this PC
                    </span>
                  </span>
                  <ChevronRight size={14} aria-hidden />
                </Button>
              </div>
            )}
            {"git url".includes(query.toLowerCase()) && (
              <div className="project-source-option">
                <Button variant="ghost" disabled={disabled} onClick={() => setSource("url")}>
                  <Link2 aria-hidden />
                  <span>
                    <strong>Git URL</strong>
                    <span className="table-subtext">Monitor a GitHub or GitLab repository URL</span>
                  </span>
                  <ChevronRight size={14} aria-hidden />
                </Button>
              </div>
            )}
            {providers
              .filter((p) => `${p.name} repository`.toLowerCase().includes(query.toLowerCase()))
              .map((provider) => (
                <div className="project-source-option" key={`${provider.kind}:${provider.slot}`}>
                  <Button
                    variant="ghost"
                    disabled={disabled || !provider.ready}
                    onClick={() => {
                      setSource(provider.kind);
                      setSlot(provider.slot);
                      setRepositoryName(undefined);
                    }}
                  >
                    {provider.icon}
                    <span>
                      <strong>
                        {provider.name} repository{provider.slot ? " (second account)" : ""}
                      </strong>
                      <span className="table-subtext">
                        {provider.ready
                          ? "Choose repositories from your connected account"
                          : "Connect and enable this provider in Source Control"}
                      </span>
                    </span>
                    {provider.ready && <ChevronRight size={14} aria-hidden />}
                  </Button>
                  {!provider.ready && (
                    <Button
                      size="sm"
                      aria-label={`Setup required for ${provider.name}${provider.slot ? " (second account)" : ""}`}
                      disabled={disabled}
                      onClick={setup}
                    >
                      Setup required
                    </Button>
                  )}
                </div>
              ))}
          </div>
          <div className="project-picker-footer">
            <span className="muted small">Choose a source before selecting a project.</span>
            <span className="muted small">
              Not supported yet: Azure DevOps, Bitbucket, Forgejo and Gitea.
            </span>
            <kbd>Esc to close</kbd>
          </div>
        </div>
      ) : source === "local" ? (
        <LocalProjectForm close={close} added={added} back={back} initialPath={initialPath ?? ""} />
      ) : source === "parent" ? (
        <ParentFolderForm close={close} added={added} back={back} />
      ) : source === "url" ? (
        <form
          className="project-url-form"
          onSubmit={(event) => {
            event.preventDefault();
            const parsed = repositoryLocation(url);
            if (!parsed) {
              setError(
                "Enter a GitHub.com or GitLab.com repository URL, such as https://github.com/owner/repository.",
              );
              return;
            }
            // shortcut: an address is asked of the provider's first ready account only, when a
            // repository only the second can read is added by address, ask each in turn.
            const account = providers.find((p) => p.kind === parsed.kind && p.ready);
            if (!account) {
              setError("Connect and enable this provider in Source Control first.");
              return;
            }
            setSlot(account.slot);
            setRepositoryName(parsed.name);
            setSource(parsed.kind);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              back();
            }
          }}
        >
          <Button variant="ghost" size="sm" onClick={back}>
            <ArrowLeft size={14} aria-hidden />
            Sources
          </Button>
          <label className="field-label">
            Repository URL
            <Input
              autoFocus
              aria-label="Repository URL"
              placeholder="https://github.com/owner/repository"
              value={url}
              maxLength={2048}
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <p className="muted small">
            HTTPS and git@ SSH URLs identify the repository. Versionstead reads it through the
            connected provider and asks you to confirm its branch before monitoring.
          </p>
          {error && (
            <p className="error-text" role="alert">
              {error}{" "}
              <Button variant="ghost" size="sm" onClick={setup}>
                Source Control settings
              </Button>
            </p>
          )}
          <div className="form-actions">
            <Button variant="primary" type="submit" disabled={disabled || !url.trim()}>
              Continue
            </Button>
          </div>
        </form>
      ) : (
        <RepositorySelection
          key={`${source}:${slot ?? ""}:${repositoryName ?? ""}`}
          kind={source}
          slot={slot}
          onBack={back}
          onDone={close}
          onAdded={added}
          {...(repositoryName ? { repositoryName } : {})}
        />
      )}
    </Dialog>
  );
}

function LocalProjectForm({
  close,
  added,
  back,
  initialPath,
}: {
  close: () => void;
  added: (id: string) => void;
  back: () => void;
  initialPath: string;
}) {
  const { connection, pending, mutate } = useMonitoring();
  const [path, setPath] = useState(initialPath);
  const [mode, setMode] = useState<Project["mode"]>("maintained");
  // Why the last attempt failed. It belongs to this form, so it never outlives it or leaks elsewhere.
  const [error, fail, clearError] = useFailure();
  const adding = pending.has(actionKeys.addProject);
  return (
    <div
      className="local-project-form"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          // Going back mid-request would drop the form, and the message with it.
          if (!adding) back();
        }
      }}
    >
      <Button variant="ghost" size="sm" disabled={adding} onClick={back}>
        <ArrowLeft size={14} aria-hidden />
        Sources
      </Button>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          clearError();
          void mutate(
            "/api/projects",
            { path: path.trim(), mode },
            decodeProject,
            "Project selected. A read-only scan is scheduled.",
            "POST",
            { key: actionKeys.addProject, onError: fail },
          ).then((project) => {
            if (project) {
              added(project.id);
              close();
            }
          });
        }}
      >
        <FolderField label="Local folder path" path={path} setPath={setPath} disabled={adding} />
        <MaintenanceIntent mode={mode} setMode={setMode} />
        <p className="muted small">
          Only explicitly selected folders are inspected. Scans read manifests and supported
          lockfiles; they do not restore dependencies or execute project scripts.
        </p>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <Button onClick={close} disabled={adding}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            disabled={!path.trim() || adding || connection !== "connected"}
          >
            {adding ? "Adding…" : "Add project"}
          </Button>
        </div>
      </form>
    </div>
  );
}
