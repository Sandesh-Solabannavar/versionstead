import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import {
  decodeFoundProjects,
  decodeProject,
  maxProjects,
  type FoundProjects,
  type Project,
} from "@versionstead/contracts/monitoring";
import { Choice } from "./components/settings-controls";
import { platformName } from "./keybindings";
import { request, useMonitoring } from "./monitoring";
import { actionKeys } from "./monitoring-actions";
import { plural } from "./monitoring-view";
import { folderPlaceholder } from "./project-sources";
import { Button, Input, useFailure } from "./ui";

/** A folder path to type or, in the desktop app, to browse for. */
export function FolderField({
  label,
  path,
  setPath,
  disabled,
  placeholder = folderPlaceholder(platformName()),
}: {
  label: string;
  placeholder?: string;
  path: string;
  setPath: (path: string) => void;
  disabled: boolean;
}) {
  const [pickerError, setPickerError] = useState<string | null>(null);
  return (
    <>
      <label className="field">
        <span>{label}</span>
        <Input
          autoFocus
          aria-label={label}
          required
          value={path}
          placeholder={placeholder}
          onChange={(event) => setPath(event.target.value)}
          autoComplete="off"
        />
      </label>
      {window.versionstead && (
        <Button
          disabled={disabled}
          onClick={() => {
            setPickerError(null);
            void window.versionstead
              ?.selectProjectDirectory()
              .then((selected) => {
                if (selected) setPath(selected);
              })
              .catch(() =>
                setPickerError(
                  "The folder picker could not be opened. Enter a local path instead.",
                ),
              );
          }}
        >
          Browse folders…
        </Button>
      )}
      {pickerError && (
        <p className="error-text" role="alert">
          {pickerError}
        </p>
      )}
    </>
  );
}

export function MaintenanceIntent({
  mode,
  setMode,
  disabled = false,
}: {
  mode: Project["mode"];
  setMode: (mode: Project["mode"]) => void;
  disabled?: boolean;
}) {
  return (
    <label className="field">
      <span>Maintenance intent</span>
      <Choice
        label="Maintenance intent"
        value={mode}
        disabled={disabled}
        items={[
          { value: "maintained", label: "Maintained by me" },
          { value: "watch", label: "Watch only" },
        ]}
        onChange={(value) => setMode(value as Project["mode"])}
      />
    </label>
  );
}

/** Folder names in a sentence, the first few when there are many. */
const nameList = (names: readonly string[]) =>
  names.length > 5
    ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more`
    : names.join(", ");

/** Focus moves to what a request found or why it failed: its button went inactive and lost it, and
 * Escape outside this form closes the whole dialog. */
const focusOnShow = (element: HTMLElement | null) => element?.focus();

/** Adds the ticked projects among those found inside one folder. Nothing is ticked beforehand. */
export function ParentFolderForm({
  close,
  added,
  back,
}: {
  close: () => void;
  added: (id: string) => void;
  back: () => void;
}) {
  const { snapshot, connection, mutate } = useMonitoring();
  const [path, setPath] = useState("");
  const [found, setFound] = useState<FoundProjects | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [mode, setMode] = useState<Project["mode"]>("maintained");
  const [working, setWorking] = useState(false);
  const [error, fail, clearError] = useFailure();
  const disabled = working || connection !== "connected";
  // The coordinator also ignores case on Windows when it looks for a project it already has.
  const key = (folder: string) =>
    snapshot?.runtime.platform === "win32" ? folder.toLowerCase() : folder;
  const monitored = new Set(snapshot?.projects.map((project) => key(project.path)));
  const open = found?.projects.filter((project) => !monitored.has(key(project.path))) ?? [];
  const chosen = open.filter((project) => selected.has(project.path));
  const room = maxProjects - (snapshot?.projects.length ?? 0);
  const search = useRef<AbortController | null>(null);
  useEffect(() => () => search.current?.abort(), []);
  const previous = () => {
    // Escape stops a running search, and waits for projects being added.
    if (working) {
      if (!found) search.current?.abort();
      return;
    }
    clearError();
    if (found) setFound(null);
    else back();
  };
  const find = async () => {
    const current = new AbortController();
    search.current = current;
    setWorking(true);
    clearError();
    try {
      setFound(
        await request("/api/projects/find", decodeFoundProjects, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: path.trim() }),
          signal: AbortSignal.any([current.signal, AbortSignal.timeout(30_000)]),
        }),
      );
      setSelected(new Set());
    } catch (failure) {
      if (current.signal.aborted) return;
      fail(failure instanceof Error ? failure.message : "The folder could not be searched.");
    } finally {
      setWorking(false);
    }
  };
  const add = async () => {
    setWorking(true);
    clearError();
    try {
      let first: string | null = null;
      for (const [index, { path: folder, name }] of chosen.entries()) {
        const project = await mutate(
          "/api/projects",
          { path: folder, mode },
          decodeProject,
          `${plural(index + 1, "project")} added. Read-only scans are scheduled.`,
          "POST",
          {
            key: actionKeys.addProject,
            onError: (message) =>
              fail(
                `${name}: ${message} ${index ? `${plural(index, "project")} before it ${index === 1 ? "was" : "were"} added. ` : ""}Untick it or try again.`,
              ),
          },
        );
        if (!project) return;
        first ??= project.id;
      }
      if (first) added(first);
      close();
    } finally {
      setWorking(false);
    }
  };
  return (
    <div
      className="repository-selection"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          previous();
        }
      }}
    >
      <div className="project-picker-toolbar">
        <Button variant="ghost" size="sm" disabled={working} onClick={previous}>
          <ArrowLeft size={14} aria-hidden />
          {found ? "Folder" : "Sources"}
        </Button>
      </div>
      {found ? (
        <>
          <p className="muted small" tabIndex={-1} ref={focusOnShow}>
            {found.projects.length
              ? `${plural(found.projects.length, "project")} inside ${found.path}.`
              : `No project with a supported lockfile inside ${found.path}. To add that folder itself, choose Local folder.`}
          </p>
          {found.projects.length > 0 && (
            <div className="repository-list">
              {found.projects.map((project) => {
                const already = monitored.has(key(project.path));
                return (
                  <label className="repository-choice" key={project.path}>
                    <input
                      type="checkbox"
                      checked={already || selected.has(project.path)}
                      disabled={disabled || already}
                      onChange={(event) => {
                        const next = new Set(selected);
                        if (event.target.checked) next.add(project.path);
                        else next.delete(project.path);
                        setSelected(next);
                      }}
                    />
                    <span className="repository-choice-name">
                      <strong>{project.name}</strong>
                      <span className="table-subtext">
                        {project.packageManager}
                        {already && " · already added"}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          {found.unsupported.length > 0 && (
            <p className="muted small">
              Not listed, because they have a package.json but not exactly one supported lockfile,
              or use links for them: {nameList(found.unsupported)}. A folder with several lockfiles
              can be added on its own when its package.json names the package manager.
            </p>
          )}
          {found.unreadable.length > 0 && (
            <p className="muted small">Could not be read: {nameList(found.unreadable)}.</p>
          )}
          {found.truncated && (
            <p className="muted small">
              This folder holds too many folders to search them all, so some projects may be missing
              here.
            </p>
          )}
          {open.length > 0 && (
            <MaintenanceIntent mode={mode} setMode={setMode} disabled={disabled} />
          )}
          {chosen.length > room && (
            <p className="error-text" role="alert">
              Versionstead monitors up to {maxProjects} projects, so you can add {Math.max(0, room)}{" "}
              more. Untick some first.
            </p>
          )}
        </>
      ) : (
        <form
          id="find-projects"
          onSubmit={(event) => {
            event.preventDefault();
            if (!working) void find();
          }}
        >
          <FolderField
            label="Parent folder path"
            placeholder={folderPlaceholder(platformName()).replace(/[\\/][^\\/]+$/, "")}
            path={path}
            setPath={setPath}
            disabled={disabled}
          />
          <p className="muted small">
            Looks one level down for folders with a package.json and a supported lockfile, by file
            name only, and one level further in a folder that is not a project itself. You choose
            which of them to add.
          </p>
        </form>
      )}
      {error && (
        <p className="error-text" role="alert" tabIndex={-1} ref={focusOnShow}>
          {error}
        </p>
      )}
      <div className="project-picker-footer">
        {found ? (
          <>
            <Button
              size="sm"
              disabled={disabled || open.length === 0}
              onClick={() =>
                setSelected(
                  new Set(chosen.length === open.length ? [] : open.map((project) => project.path)),
                )
              }
            >
              {open.length > 0 && chosen.length === open.length ? "Clear selection" : "Select all"}
            </Button>
            <Button
              variant="primary"
              disabled={disabled || chosen.length === 0 || chosen.length > room}
              onClick={() => void add()}
            >
              {working ? "Adding…" : `Add ${plural(chosen.length, "project")}`}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={close}>Cancel</Button>
            <Button
              variant="primary"
              type="submit"
              form="find-projects"
              // Disabled, it would lose focus, and Escape would close the dialog instead of stopping the search.
              aria-disabled={working}
              disabled={connection !== "connected" || !path.trim()}
            >
              {working ? "Searching…" : "Find projects"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
