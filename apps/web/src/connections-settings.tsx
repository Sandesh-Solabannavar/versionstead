import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Autocomplete } from "@base-ui/react/autocomplete";
import {
  ArrowLeft,
  ChevronsLeftRightEllipsis,
  Copy,
  Ellipsis,
  Monitor,
  Plus,
  Terminal,
} from "lucide-react";
import {
  decodeInvitation,
  decodeSshHostList,
  isTailscalePeerAddress,
  parsePairingInvitation,
  remotePairingFields,
  type SshTarget,
  type ConnectedComputer,
} from "@versionstead/contracts/application";
import { decodeDevice } from "@versionstead/contracts/monitoring";
import { useApplication } from "./application";
import { request, useMonitoring } from "./monitoring";
import { actionKeys } from "./monitoring-actions";
import { computerStatus } from "./computer-evidence";
import { ConnectionFailure } from "./connection-failure";
import { backgroundSummary, bootHostBadge, firewallName } from "./monitoring-view";
import { SettingGroup, SettingRow, Choice } from "./components/settings-controls";
import { credentialStorageMessage } from "./source-control-status";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./components/ui/menu";
import { Switch } from "./components/ui/switch";
import { RefreshIcon } from "./components/ui/refresh-icon";
import { Button, ConfirmDialog, Dialog, Input, timestamp, useFailure, useNow } from "./ui";
import { cn } from "./lib/utils";

const credentialNoteId = "credential-storage-note";

function ConnectionModeCard({
  selected,
  title,
  description,
  icon,
  disabled,
  onClick,
}: {
  selected: boolean;
  title: string;
  description: string;
  icon: ReactNode;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      className={`connection-mode-card ${selected ? "selected" : ""}`}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="connection-mode-icon">{icon}</span>
      <span>
        <strong>{title}</strong>
        <span>{description}</span>
      </span>
    </button>
  );
}

function sshFields(host: string, username: string, port: string): SshTarget {
  const parsed =
    /^(?:([a-zA-Z0-9_][a-zA-Z0-9_.-]*)@)?([a-zA-Z0-9][a-zA-Z0-9._-]{0,252})(?::(\d+))?$/.exec(
      host.trim(),
    );
  const user = username.trim() || parsed?.[1];
  const number = Number(port.trim() || parsed?.[3] || "22");
  if (
    !parsed ||
    (user && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/.test(user)) ||
    !Number.isInteger(number) ||
    number < 1 ||
    number > 65535
  )
    throw new Error("Enter a valid SSH host, username, and port from 1 to 65535.");
  return {
    host: parsed[2]!,
    ...(user ? { username: user } : {}),
    ...(port.trim() || parsed[3] ? { port: number } : {}),
  };
}

export function AddEnvironmentDialog({ close }: { close: () => void }) {
  const { connectComputer, snapshot: app } = useApplication();
  const { connection } = useMonitoring();
  const [mode, setMode] = useState<"remote" | "ssh">("remote");
  const [host, setHost] = useState("");
  const [code, setCode] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [username, setUsername] = useState("");
  const [port, setPort] = useState("");
  const [target, setTarget] = useState<SshTarget | null>(null);
  const [discovery, setDiscovery] = useState<ReturnType<typeof decodeSshHostList> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [back, setBack] = useState(false);
  const backNote = useId();
  // The PC whose link is in the fields, when that link asks to read this PC too.
  const asking = useMemo(() => {
    try {
      const { identity } = parsePairingInvitation(remotePairingFields(host, code));
      return identity.mutual ? identity.label : null;
    } catch {
      return null;
    }
  }, [host, code]);
  const sharingHere = !!app?.sharing.enabled && !app.sharing.error;
  const giveBack = back && mode === "remote" && asking !== null && sharingHere;
  const autocompleteContainer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (mode !== "ssh") return;
    const controller = new AbortController();
    void request("/api/application/ssh-hosts", decodeSshHostList, {
      signal: controller.signal,
    }).then(setDiscovery, (failure) => {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : "SSH hosts could not be loaded.");
    });
    return () => controller.abort();
  }, [mode]);
  const changeHost = (value: string) => {
    setError(null);
    try {
      const parsed = parsePairingInvitation(value);
      setHost(parsed.host);
      setCode(parsed.pairingCode);
    } catch {
      setHost(value);
    }
  };
  const submit = async () => {
    setError(null);
    try {
      if (mode === "ssh" && !target) {
        setTarget(sshFields(sshHost, username, port));
        return;
      }
      const invitation = remotePairingFields(host, code);
      setPending(true);
      await connectComputer(
        invitation,
        mode === "ssh" ? (target ?? undefined) : undefined,
        giveBack,
      );
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The environment could not connect.");
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog
      title="Add Environment"
      description="Pair another environment to this client."
      className="environment-dialog"
      dismissible={!pending}
      onClose={close}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        aria-busy={pending}
      >
        <div className="connection-mode-grid">
          <ConnectionModeCard
            selected={mode === "remote"}
            title="Remote link"
            description="Enter a backend host and pairing code."
            icon={<ChevronsLeftRightEllipsis size={16} aria-hidden />}
            disabled={pending}
            onClick={() => {
              setMode("remote");
              setError(null);
            }}
          />
          <ConnectionModeCard
            selected={mode === "ssh"}
            title="SSH"
            description="Use local SSH config, agent, and tunnels for the backend."
            icon={<Terminal size={16} aria-hidden />}
            disabled={pending}
            onClick={() => {
              setMode("ssh");
              setError(null);
            }}
          />
        </div>
        {mode === "ssh" && !target ? (
          <div className="connection-fields">
            <div ref={autocompleteContainer}>
              <label htmlFor="environment-ssh-host" className="field-label">
                SSH host or alias
              </label>
              <Autocomplete.Root
                items={discovery?.hosts ?? []}
                itemToStringValue={(item) => item.host}
                value={sshHost}
                openOnInputClick
                onValueChange={(value, details) => {
                  setSshHost(value);
                  if (details.reason === "item-press") {
                    const selected = discovery?.hosts.find((item) => item.host === value);
                    if (selected) {
                      setUsername(selected.username ?? "");
                      setPort(selected.port ? String(selected.port) : "");
                    }
                  }
                }}
              >
                <Autocomplete.Input
                  id="environment-ssh-host"
                  render={<Input />}
                  placeholder="Search hosts or type devbox"
                  disabled={pending}
                  spellCheck={false}
                />
                <Autocomplete.Portal container={autocompleteContainer}>
                  <Autocomplete.Positioner sideOffset={4} className="z-[130]">
                    <Autocomplete.Popup className="ssh-host-suggestions">
                      <Autocomplete.Empty>
                        No matching saved hosts. You can type a hostname.
                      </Autocomplete.Empty>
                      <Autocomplete.List>
                        {(item: SshTarget) => (
                          <Autocomplete.Item
                            key={item.host}
                            value={item}
                            className="connection-menu-item"
                          >
                            <strong>{item.host}</strong>
                            <span className="muted">
                              {item.username ? `${item.username}@` : ""}
                              {item.host}
                              {item.port ? `:${item.port}` : ""}
                            </span>
                          </Autocomplete.Item>
                        )}
                      </Autocomplete.List>
                    </Autocomplete.Popup>
                  </Autocomplete.Positioner>
                </Autocomplete.Portal>
              </Autocomplete.Root>
            </div>
            <div className="connection-input-grid ssh">
              <label className="field-label">
                Username
                <Input
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="root"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={pending}
                />
              </label>
              <label className="field-label">
                Port
                <Input
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  placeholder="22"
                  inputMode="numeric"
                  maxLength={5}
                  disabled={pending}
                />
              </label>
            </div>
            {discovery?.error && (
              <p className="muted small" role="status">
                {discovery.error}
              </p>
            )}
          </div>
        ) : (
          <div className="connection-fields">
            {mode === "ssh" && target && (
              <div className="connection-ssh-summary">
                <Button variant="ghost" disabled={pending} onClick={() => setTarget(null)}>
                  <ArrowLeft size={14} aria-hidden /> SSH details
                </Button>
                <span className="muted small">
                  {target.host} · Verify the running monitor with its pairing link.
                </span>
              </div>
            )}
            <div className="connection-input-grid remote">
              <label className="field-label">
                Host
                <Input
                  value={host}
                  onChange={(e) => changeHost(e.target.value)}
                  placeholder="100.100.10.20:4389"
                  autoComplete="off"
                  maxLength={4096}
                  spellCheck={false}
                  disabled={pending}
                />
              </label>
              <label className="field-label">
                Pairing code
                <Input
                  value={code}
                  onChange={(e) => {
                    setCode(e.target.value);
                    setError(null);
                  }}
                  placeholder="PAIRCODE"
                  type="password"
                  autoComplete="off"
                  maxLength={2048}
                  spellCheck={false}
                  disabled={pending}
                />
              </label>
            </div>
            <p className="muted small">
              Paste a full pairing URL into Host to fill both fields automatically.
            </p>
            {mode === "remote" && asking !== null && (
              <label className="repository-choice">
                <input
                  type="checkbox"
                  // The name is the visible label alone; the line under it reads as its description.
                  aria-label={`Let ${asking} read this PC too`}
                  aria-describedby={backNote}
                  checked={giveBack}
                  disabled={pending || !sharingHere}
                  onChange={(event) => setBack(event.target.checked)}
                />
                <span>
                  Let {asking} read this PC too
                  <span id={backNote} className="muted small block">
                    {sharingHere
                      ? `${asking} asked for it. It gets the same read access a pairing link made here would give.`
                      : "Turn on Network access on this PC first."}
                  </span>
                </span>
              </label>
            )}
          </div>
        )}
        {error && (
          <p className="connection-form-error" role="alert">
            {error}
          </p>
        )}
        <Button
          className="connection-submit"
          type="submit"
          disabled={
            pending ||
            connection !== "connected" ||
            (mode === "ssh" && discovery?.available === false)
          }
        >
          {pending ? (
            <RefreshIcon size="sm" refreshing aria-hidden />
          ) : (
            <Plus size={14} aria-hidden />
          )}
          {pending ? "Adding…" : "Add environment"}
        </Button>
      </form>
    </Dialog>
  );
}

function SavedEnvironment({
  computer,
  connected,
}: {
  computer: ConnectedComputer;
  connected: boolean;
}) {
  const { change, removeComputer } = useApplication();
  const { pending } = useMonitoring();
  // Every action on this environment waits for the one running on it, and no other.
  const key = actionKeys.environment(computer.id);
  const disabled = !connected || pending.has(key);
  const enabled = computer.enabled !== false;
  const status = computerStatus(computer);
  const [removing, setRemoving] = useState(false);
  const [removeError, failRemove, clearRemoveError] = useFailure(removing);
  // The address being typed, or null while its dialog is closed.
  const [address, setAddress] = useState<string | null>(null);
  const [addressError, failAddress, clearAddressError] = useFailure(address !== null);
  return (
    <div className="saved-environment">
      <div className="saved-environment-main">
        <div className="environment-icon">
          <Monitor size={17} aria-hidden />
          <span className={`environment-status ${status.tone}`} />
        </div>
        <div className="saved-environment-description">
          <Link to="/computers/$computerId" params={{ computerId: computer.id }}>
            {computer.label}
          </Link>
          <p>
            {computer.ssh ? `SSH · ${computer.ssh.host}` : computer.origin} · {status.label}
          </p>
        </div>
        <Switch
          aria-label={`Enable ${computer.label}`}
          checked={enabled}
          disabled={disabled || removing}
          onCheckedChange={(value) => {
            void change(
              "computers/enabled",
              { id: computer.id, enabled: value },
              value ? "Environment enabled." : "Environment disabled. Saved evidence is retained.",
              "PATCH",
              { key },
            );
          }}
        />
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                className="utility-button"
                aria-label={`More actions for ${computer.label}`}
              />
            }
          >
            <Ellipsis size={15} aria-hidden />
          </MenuTrigger>
          <MenuPopup>
            <MenuItem
              disabled={disabled || !enabled}
              onClick={() => {
                void change(
                  "computers/refresh",
                  { id: computer.id },
                  "Environment evidence refreshed.",
                  "POST",
                  { key },
                );
              }}
            >
              Refresh evidence
            </MenuItem>
            <MenuItem
              disabled={disabled || !enabled}
              onClick={() => {
                void change(
                  "computers/scan",
                  { id: computer.id },
                  "Read-only scan requested.",
                  "POST",
                  { key },
                );
              }}
            >
              Scan selected sources
            </MenuItem>
            {!computer.ssh && (
              <MenuItem
                disabled={disabled || !enabled}
                onClick={() => {
                  clearAddressError();
                  setAddress(computer.origin);
                }}
              >
                Change address…
              </MenuItem>
            )}
            <MenuItem
              disabled={disabled || removing}
              className="error-text"
              onClick={() => {
                clearRemoveError();
                setRemoving(true);
              }}
            >
              Remove environment
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      {enabled && computer.error && <ConnectionFailure computer={computer} />}
      {computer.checkedAt && (
        <p className="saved-environment-received">Last received {timestamp(computer.checkedAt)}</p>
      )}
      {address !== null && (
        <Dialog
          title="Change address"
          description={`Where ${computer.label} answers now, for example after its router gave it a new address. The pairing and what this PC may do there are kept.`}
          dismissible={!pending.has(key)}
          onClose={() => setAddress(null)}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              clearAddressError();
              void change(
                "computers/address",
                { id: computer.id, address: address.trim() },
                "Address changed.",
                "PATCH",
                { key, onError: failAddress },
              ).then((result) => {
                if (result) setAddress(null);
              });
            }}
          >
            <Input
              aria-label={`Address of ${computer.label}`}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="192.168.1.20:4389"
              autoComplete="off"
              maxLength={300}
              spellCheck={false}
              disabled={pending.has(key)}
            />
            {addressError && (
              <p className="error-text mt-3" role="alert">
                {addressError}
              </p>
            )}
            <div className="row-actions mt-3">
              <Button onClick={() => setAddress(null)} disabled={pending.has(key)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={disabled || !address.trim()}>
                Change address
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {removing && (
        <Dialog
          title="Remove environment?"
          description="Saved evidence and this connection will be removed, and the other PC is asked to stop listing this one if it still does. You are told if it could not be reached."
          dismissible={!pending.has(key)}
          onClose={() => setRemoving(false)}
        >
          {removeError && (
            <p className="error-text" role="alert">
              {removeError}
            </p>
          )}
          <div className={cn("row-actions", removeError && "mt-3")}>
            <Button onClick={() => setRemoving(false)} disabled={pending.has(key)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={disabled}
              onClick={() => {
                clearRemoveError();
                void removeComputer(computer, { key, onError: failRemove }).then((removed) => {
                  if (removed) setRemoving(false);
                });
              }}
            >
              Remove environment
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

export function ConnectionsSettings() {
  const { snapshot: app, change, discovering, discover } = useApplication();
  const { snapshot, pending, connection, mutate } = useMonitoring();
  const [addOpen, setAddOpen] = useState(false);
  const [networkOpen, setNetworkOpen] = useState(false);
  // The client whose access is being revoked, awaiting confirmation.
  const [revoking, setRevoking] = useState<string | null>(null);
  // The client being allowed to start updates, awaiting confirmation.
  const [allowing, setAllowing] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [port, setPort] = useState("");
  const [invite, setInvite] = useState<ReturnType<typeof decodeInvitation> | null>(null);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  // Whether the pairing link on show was made for both ways. A link made from the row starts one way.
  const [bothWays, setBothWays] = useState(false);
  const now = useNow();
  // A dialog shows why its own action failed, since a toast cannot be reached from a modal dialog.
  // If a dialog has closed by the time the answer arrives, a toast says it instead.
  const [networkError, failNetwork, clearNetworkError] = useFailure(networkOpen);
  // The name being typed for this PC, or null while its dialog is closed.
  const [naming, setNaming] = useState<string | null>(null);
  const [nameError, failName, clearNameError] = useFailure(naming !== null);
  const [inviteError, failInvite, clearInviteError] = useFailure(invite !== null);
  const revokingOpen = app?.sharing.clients.some((client) => client.id === revoking) ?? false;
  const [revokeError, failRevoke, clearRevokeError] = useFailure(revokingOpen);
  const allowingOpen = app?.sharing.clients.some((client) => client.id === allowing) ?? false;
  const [allowError, failAllow, clearAllowError] = useFailure(allowingOpen);
  useEffect(() => {
    if (!invite) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [invite]);
  if (!app || !snapshot) return null;
  const storageNote = credentialStorageMessage(app);
  const connected = connection === "connected";
  // Each control waits only for its own action, so a slow one never holds back the rest.
  const waiting = (key: string) => !connected || pending.has(key);
  const renameKey = "device:rename";
  const applying = pending.has(actionKeys.sharing);
  // Network access, pairing, and saved environments all keep a protected credential. Where there is
  // no protected storage they stay off, and the note explains why.
  const protectedCredentials = app.credentialStorageAvailable;
  const noteId = protectedCredentials ? undefined : credentialNoteId;
  const revokingClient = app.sharing.clients.find((client) => client.id === revoking);
  const allowingClient = app.sharing.clients.find((client) => client.id === allowing);
  const setClientUpdates = (id: string, allowed: boolean, onError?: (message: string) => void) =>
    change(
      "clients/updates",
      { id, allowed },
      allowed ? "Updates allowed." : "Updates no longer allowed.",
      "PATCH",
      { key: actionKeys.client(id), onError },
    );
  const chosen = address || app.sharing.address || app.networkAddresses[0] || "";
  const chosenPort = port || String(app.sharing.port);
  const tailscale = app.tailscale ?? null;
  // Require the cached Tailscale IP to still be assigned to a live interface so stopping Tailscale clears stale UI.
  const liveTailscaleIp =
    tailscale?.running && tailscale.ip && app.networkAddresses.includes(tailscale.ip)
      ? tailscale.ip
      : null;
  const tailnetAddress =
    liveTailscaleIp ?? app.networkAddresses.find((a) => isTailscalePeerAddress(a));
  const origin = app.sharing.enabled ? `https://${app.sharing.address}:${app.sharing.port}` : null;
  // Paired PCs refuse the certificate after this, and only a new pairing follows a new one: said a
  // month ahead, so the owner can choose the day.
  const certificateEnds = app.sharing.certificateExpiresAt ?? null;
  const certificateEnding =
    !app.sharing.error &&
    certificateEnds !== null &&
    Date.parse(certificateEnds) - now < 30 * 86_400_000;
  const remaining = invite
    ? Math.max(0, Math.ceil((Date.parse(invite.expiresAt) - clock) / 1000))
    : 0;
  const pairing = invite ? parsePairingInvitation(invite.invitation) : null;
  const copy = (value: string) => {
    void navigator.clipboard.writeText(value).then(
      () => setCopyMessage("Copied."),
      () => setCopyMessage("Select the field and copy it manually."),
    );
  };
  // `onError` is for a dialog that shows the failure itself; from a menu or button it is a toast.
  const makeInvitation = (onError?: (message: string) => void, mutual = bothWays) => {
    clearInviteError();
    void mutate(
      "/api/application/invitation",
      mutual ? { mutual } : {},
      decodeInvitation,
      "Pairing link created.",
      "POST",
      { key: actionKeys.invitation, onError },
    ).then((result) => {
      if (result) {
        setInvite(result);
        setBothWays(mutual);
        setClock(Date.now());
        setCopyMessage(null);
      }
    });
  };
  const openNetwork = (next?: string) => {
    clearNetworkError();
    setAddress(next ?? app.sharing.address ?? "");
    setPort(String(app.sharing.port));
    setNetworkOpen(true);
  };
  return (
    <div className="connections-settings">
      {storageNote && (
        <p id={credentialNoteId} role="status" className="source-control-note">
          {storageNote} Network access, Tailscale setup, and Add environment stay off here.
        </p>
      )}
      <SettingGroup
        title={
          <span className="environment-section-title">
            <Monitor size={16} aria-hidden />
            {snapshot.device.label}
          </span>
        }
        action={
          <Menu>
            <MenuTrigger
              render={
                <Button
                  variant="ghost"
                  className="utility-button"
                  aria-label="More actions for this machine"
                />
              }
            >
              <Ellipsis size={15} aria-hidden />
            </MenuTrigger>
            <MenuPopup>
              <MenuItem
                disabled={!connected || discovering}
                onClick={() => {
                  void discover();
                }}
              >
                Refresh connections
              </MenuItem>
              <MenuItem
                disabled={!connected}
                onClick={() => {
                  clearNameError();
                  setNaming(snapshot.device.label);
                }}
              >
                Rename this PC…
              </MenuItem>
              <MenuItem
                disabled={
                  waiting(actionKeys.invitation) || !app.sharing.enabled || !!app.sharing.error
                }
                onClick={() => makeInvitation(undefined, false)}
              >
                Create pairing link
              </MenuItem>
              <MenuItem
                disabled={waiting(actionKeys.sharing) || !protectedCredentials}
                onClick={() => openNetwork()}
              >
                Configure network access
              </MenuItem>
            </MenuPopup>
          </Menu>
        }
      >
        <SettingRow
          label="Network access"
          description={
            <>
              {app.sharing.error ??
                (origin ? `${origin} · Paired devices only.` : "Limited to this machine.")}
              {app.sharing.notice && (
                <>
                  {" "}
                  <span role="status">{app.sharing.notice}</span>
                </>
              )}
              {certificateEnding && (
                <>
                  {" "}
                  <span role="status">
                    The HTTPS certificate of this PC expires {timestamp(certificateEnds)}. Paired
                    PCs cannot read this PC after that until you turn Network access off and on, and
                    they must then pair again.
                  </span>
                </>
              )}
            </>
          }
        >
          <div className="row-actions">
            {origin && (
              <Button
                variant="ghost"
                disabled={waiting(actionKeys.invitation)}
                onClick={() => makeInvitation(undefined, false)}
              >
                Pair device
              </Button>
            )}
            <Switch
              aria-label="Enable network access"
              aria-describedby={noteId}
              checked={app.sharing.enabled}
              disabled={waiting(actionKeys.sharing) || !protectedCredentials}
              onCheckedChange={() => openNetwork()}
            />
          </div>
        </SettingRow>
        <SettingRow
          label="Tailscale network"
          description={
            tailnetAddress
              ? tailscale?.dnsName
                ? `Connected as ${tailscale.dnsName} (${tailnetAddress}). Encrypted pairing stays on your tailnet.`
                : `Encrypted pairing through ${tailnetAddress}. Both PCs must be on your tailnet.`
              : tailscale?.error
                ? tailscale.error
                : app.tools.tailscale.available
                  ? "Sign in to Tailscale to connect your PCs across networks."
                  : "Start Tailscale to connect your PCs across networks."
          }
        >
          {tailnetAddress ? (
            <Button
              variant="ghost"
              aria-describedby={noteId}
              disabled={waiting(actionKeys.sharing) || !protectedCredentials}
              onClick={() => openNetwork(tailnetAddress)}
            >
              {app.sharing.enabled && app.sharing.address === tailnetAddress
                ? "Configure"
                : "Set up"}
            </Button>
          ) : (
            <Button
              variant="ghost"
              className="utility-button"
              aria-label="Refresh network connections"
              disabled={!connected || discovering}
              onClick={() => {
                void discover();
              }}
            >
              <RefreshIcon size="sm" refreshing={discovering} aria-hidden />
            </Button>
          )}
        </SettingRow>
        <SettingRow label="Background monitoring" description={backgroundSummary(snapshot.runtime)}>
          <span className="muted small">
            {snapshot.runtime.host === "boot-task"
              ? bootHostBadge(snapshot.runtime.platform)
              : snapshot.runtime.mode === "background"
                ? "Background host"
                : "Owner session"}
          </span>
        </SettingRow>
      </SettingGroup>
      {(app.sharing.enabled || app.sharing.clients.length > 0) && (
        <details className="authorized-clients">
          <summary>
            Authorized clients <span>{app.sharing.clients.length} paired · One-time links</span>
          </summary>
          <div className="setting-group">
            <SettingRow
              label="Pairing links"
              description="Create a single-use link for another PC. A new link replaces the previous unused link."
            >
              <Button
                disabled={
                  waiting(actionKeys.invitation) || !app.sharing.enabled || !!app.sharing.error
                }
                onClick={() => makeInvitation(undefined, false)}
              >
                Create pairing link
              </Button>
            </SettingRow>
            {app.sharing.clients.map((client) => (
              <Fragment key={client.id}>
                <SettingRow
                  label={client.label}
                  searchable={false}
                  description={
                    <>
                      Paired {timestamp(client.createdAt)} ·{" "}
                      {client.lastReadAt ? (
                        <>Last read {timestamp(client.lastReadAt)}</>
                      ) : (
                        "Not read since Versionstead started"
                      )}{" "}
                      · {client.canUpdate === true ? "Can start updates" : "Cannot start updates"}
                    </>
                  }
                >
                  <Switch
                    aria-label={`Allow updates from ${client.label}`}
                    checked={client.canUpdate === true}
                    disabled={waiting(actionKeys.client(client.id))}
                    onCheckedChange={(value) => {
                      if (value) {
                        clearAllowError();
                        setAllowing(client.id);
                      } else void setClientUpdates(client.id, false);
                    }}
                  />
                  <Button
                    variant="ghost"
                    disabled={waiting(actionKeys.client(client.id))}
                    onClick={() => {
                      clearRevokeError();
                      setRevoking(client.id);
                    }}
                  >
                    Revoke access
                  </Button>
                </SettingRow>
                <SettingRow
                  label={`Snooze and ignore from ${client.label}`}
                  searchable={false}
                  description="Lets that PC hide this PC's findings. Each rule it makes is listed under Snoozed & ignored with its name."
                >
                  <Switch
                    aria-label={`Allow ${client.label} to snooze and ignore this PC's findings`}
                    checked={client.canTriage === true}
                    disabled={waiting(actionKeys.client(client.id))}
                    onCheckedChange={(allowed) => {
                      void change(
                        "clients/triage",
                        { id: client.id, allowed },
                        allowed
                          ? "Snooze and ignore allowed."
                          : "Snooze and ignore no longer allowed.",
                        "PATCH",
                        { key: actionKeys.client(client.id) },
                      );
                    }}
                  />
                </SettingRow>
              </Fragment>
            ))}
          </div>
        </details>
      )}
      <SettingGroup
        title="Environments"
        action={
          <Button
            variant="ghost"
            aria-describedby={noteId}
            disabled={!connected || !protectedCredentials}
            onClick={() => setAddOpen(true)}
          >
            <Plus size={13} aria-hidden /> Add environment
          </Button>
        }
      >
        {app.computers.length ? (
          app.computers.map((computer) => (
            <SavedEnvironment key={computer.id} computer={computer} connected={connected} />
          ))
        ) : (
          <div className="empty-environments">
            <span className="empty-environment-icon">
              <ChevronsLeftRightEllipsis size={20} aria-hidden />
            </span>
            <h3>No saved remote environments</h3>
            <p>
              Click “Add environment” to pair another
              <br />
              PC over your local network, Tailscale, or SSH.
            </p>
          </div>
        )}
      </SettingGroup>
      {addOpen && <AddEnvironmentDialog close={() => setAddOpen(false)} />}
      {revokingClient && (
        <ConfirmDialog
          danger
          title={`Revoke access for ${revokingClient.label}?`}
          description="That PC can no longer read this PC's evidence or request scans. Create a new pairing link to let it connect again. Snooze and ignore rules it made here stay until you remove them under Snoozed & ignored."
          confirmLabel="Revoke access"
          pending={pending.has(actionKeys.client(revokingClient.id))}
          error={revokeError}
          onClose={() => setRevoking(null)}
          onConfirm={() => {
            clearRevokeError();
            void change(
              "computers/revoke",
              { id: revokingClient.id },
              // The last client gone while Network access is off: nothing holds the certificate's pin.
              !app.sharing.enabled && app.sharing.clients.length === 1
                ? "Client access revoked. No PC is paired and Network access is off, so this PC's certificate was removed from the keychain."
                : "Client access revoked.",
              "POST",
              { key: actionKeys.client(revokingClient.id), onError: failRevoke },
            ).then((result) => {
              if (result) setRevoking(null);
            });
          }}
        />
      )}
      {allowingClient && (
        <ConfirmDialog
          title="Allow updates?"
          description={`${allowingClient.label} will be able to install verified updates of this PC's npm and Bun global tools, and to update and restart Versionstead on this PC.`}
          confirmLabel="Allow updates"
          pending={pending.has(actionKeys.client(allowingClient.id))}
          error={allowError}
          onClose={() => setAllowing(null)}
          onConfirm={() => {
            clearAllowError();
            void setClientUpdates(allowingClient.id, true, failAllow).then((result) => {
              if (result) setAllowing(null);
            });
          }}
        />
      )}
      {networkOpen && (
        <Dialog
          title={app.sharing.enabled ? "Configure network access" : "Enable network access?"}
          description="Let paired devices read this PC's evidence and request scans of its selected sources. Paired PCs you allow can also start verified updates."
          className="network-dialog"
          dismissible={!applying}
          onClose={() => setNetworkOpen(false)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              clearNetworkError();
              void change(
                "sharing",
                { enabled: true, address: chosen, port: Number(chosenPort) },
                "Network access enabled.",
                "PATCH",
                { key: actionKeys.sharing, onError: failNetwork },
              ).then((result) => {
                if (result) {
                  setInvite(null);
                  setNetworkOpen(false);
                }
              });
            }}
          >
            <div className="connection-input-grid remote">
              <div>
                <label className="field-label">Network address</label>
                <Choice
                  label="Sharing network address"
                  value={chosen}
                  items={[
                    ...new Set([
                      ...app.networkAddresses,
                      ...(app.sharing.address ? [app.sharing.address] : []),
                    ]),
                  ].map((value) => ({
                    value,
                    label: `${value}${isTailscalePeerAddress(value) ? " · Tailscale" : ""}`,
                  }))}
                  disabled={waiting(actionKeys.sharing)}
                  onChange={setAddress}
                />
              </div>
              <label className="field-label">
                Port
                <Input
                  aria-label="Sharing port"
                  value={chosenPort}
                  onChange={(e) => setPort(e.target.value)}
                  type="number"
                  min={1024}
                  max={65535}
                  required
                  disabled={waiting(actionKeys.sharing)}
                />
              </label>
            </div>
            <p className="muted small">
              Allow the chosen port for trusted LAN or tailnet peers in{" "}
              {firewallName(snapshot.runtime.platform)}. A pairing link is still required.
            </p>
            {!chosen && (
              <p className="connection-form-error">
                No LAN or Tailscale IPv4 address was detected. Connect to your network and refresh.
              </p>
            )}
            {app.sharing.error && (
              <p className="connection-form-error" role="alert">
                {app.sharing.error}
              </p>
            )}
            {/* A failed change is usually also the saved sharing error: say it once. */}
            {networkError && networkError !== app.sharing.error && (
              <p className="connection-form-error" role="alert">
                {networkError}
              </p>
            )}
            <div className="row-actions">
              {(app.sharing.enabled || app.sharing.clients.length > 0) && (
                <Button
                  variant="danger"
                  disabled={waiting(actionKeys.sharing)}
                  onClick={() => {
                    clearNetworkError();
                    void change(
                      "sharing",
                      { enabled: false },
                      app.sharing.clients.length > 0
                        ? "Network access disabled. Paired PCs and this PC's certificate are kept, so they can read it again when it is back on."
                        : "Network access disabled. No PC is paired, so this PC's certificate was removed from the keychain.",
                      "PATCH",
                      { key: actionKeys.sharing, onError: failNetwork },
                    ).then((result) => {
                      if (result) {
                        setInvite(null);
                        setNetworkOpen(false);
                      }
                    });
                  }}
                >
                  Disable network access
                </Button>
              )}
              <Button disabled={waiting(actionKeys.sharing)} onClick={() => setNetworkOpen(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={waiting(actionKeys.sharing) || !chosen}
              >
                {applying ? "Applying…" : app.sharing.enabled ? "Save" : "Enable"}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {naming !== null && (
        <Dialog
          title="Rename this PC"
          description="The name this PC goes by here and on the PCs connected to it, which pick it up the next time they read this one. Pairings are not affected."
          dismissible={!pending.has(renameKey)}
          onClose={() => setNaming(null)}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              clearNameError();
              void mutate(
                "/api/device",
                { label: naming },
                decodeDevice,
                "This PC was renamed.",
                "PATCH",
                { key: renameKey, onError: failName },
              ).then((result) => {
                if (result) setNaming(null);
              });
            }}
          >
            <Input
              aria-label="Name of this PC"
              value={naming}
              onChange={(event) => setNaming(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={pending.has(renameKey)}
            />
            {nameError && (
              <p className="error-text mt-3" role="alert">
                {nameError}
              </p>
            )}
            <div className="row-actions mt-3">
              <Button onClick={() => setNaming(null)} disabled={pending.has(renameKey)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={waiting(renameKey) || !naming.trim()}
              >
                Rename
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {invite && pairing && app.sharing.enabled && (
        <Dialog
          title="Pair another device"
          description="Paste this link into Add Environment on the other PC. It grants evidence reads and selected-source scans."
          className="pair-device-dialog"
          dismissible={!pending.has(actionKeys.invitation)}
          onClose={() => {
            setInvite(null);
            setCopyMessage(null);
          }}
        >
          <label className="field-label">
            Pairing link
            <Input
              readOnly
              value={pairing.url}
              aria-label="Pairing link"
              onFocus={(e) => e.target.select()}
            />
          </label>
          <div className="row-actions">
            <Button disabled={!remaining} onClick={() => copy(pairing.url)}>
              <Copy size={14} aria-hidden />
              Copy link
            </Button>
            <Button
              variant="ghost"
              disabled={!remaining || waiting(actionKeys.invitation)}
              onClick={() => makeInvitation(failInvite)}
            >
              Create new link
            </Button>
          </div>
          <label className="field-label flex-row items-center justify-between gap-3">
            <span>
              Also read that PC from here
              <span className="muted small block">
                The other PC is asked to let this one read it in the same step. Changing this makes
                a new link.
              </span>
            </span>
            <Switch
              aria-label="Also read that PC from here"
              checked={bothWays}
              disabled={waiting(actionKeys.invitation)}
              onCheckedChange={(value) => makeInvitation(failInvite, value)}
            />
          </label>
          {inviteError && (
            <p className="connection-form-error" role="alert">
              {inviteError}
            </p>
          )}
          <p className="muted small">
            {remaining
              ? `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}. Single use.`
              : "This link has expired. Create a new link."}
          </p>
          {/* The countdown ticks every second, so it is not a live region; only the expiry is announced. */}
          <p role="status" className="sr-only">
            {remaining ? "" : "The pairing link has expired."}
          </p>
          <details className="pairing-manual">
            <summary>Enter host and code separately</summary>
            <label className="field-label">
              Host
              <Input readOnly value={pairing.host} onFocus={(e) => e.target.select()} />
            </label>
            <label className="field-label">
              Pairing code
              <Input
                readOnly
                type="password"
                value={pairing.pairingCode}
                onFocus={(e) => e.target.select()}
              />
            </label>
            <Button disabled={!remaining} onClick={() => copy(pairing.pairingCode)}>
              Copy pairing code
            </Button>
          </details>
          {copyMessage && (
            <p role="status" className="muted small">
              {copyMessage}
            </p>
          )}
        </Dialog>
      )}
    </div>
  );
}
