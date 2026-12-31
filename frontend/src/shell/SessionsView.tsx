import { useEffect, useId, useState, type ReactNode, type ButtonHTMLAttributes } from "react";
import { useAccess } from "../client/access";
import { ask } from "../client/ask";
import { writeNativeClipboard } from "../client/clipboard";
import { reasonOf } from "../client/errors";
import type {
  ControlCommand,
  RemoteAccessAction,
  RemoteAccessState,
  SessionSummary,
} from "../generated/api";
import { useResource } from "../client/resource";
import { Button } from "../kit/Button";
import { Chip } from "../kit/Chips";
import type { IconName } from "../kit/icons";
import { ContextMenu } from "../kit/ContextMenu";
import { Checkbox } from "../kit/Fields";
import { Icon } from "../kit/Icon";
import { FIELD, QUIET } from "../kit/look";
import type { MenuEntry } from "../kit/Menu";
import { Refusal } from "../kit/Refusal";
import { SectionCaption } from "../kit/SectionCaption";
import { Switch } from "../kit/Switch";
import { Tabs } from "../kit/Tabs";
import { presenceColor } from "../session/Presence";
import { useCommand, useParticipants, useSession } from "../session/session";
import { ConnectDialog } from "./ConnectDialog";

const COPIED_MS = 1500;
/** How much of a Session's id names it in the list, which has no other name to show. */
const SHORT_ID = 6;
/** What a session without a join link says when the backend did not say why. */
const NO_LINK = "No join link";
const SESSION_TABS = ["Session", "Remote access"] as const;
type SessionsTab = (typeof SESSION_TABS)[number];

/** The Sessions of this backend, current while `enabled`; empty when there is none or the list is unavailable. */
function useServerSessions(enabled: boolean): readonly SessionSummary[] {
  const { value } = useResource(["sessions"], enabled ? "GET /api/sessions" : null);
  return value ?? [];
}

/** Puts `text` on the clipboard; false where the page may not (an insecure origin), so the caller can fall back. */
async function copy(text: string): Promise<boolean> {
  try {
    await writeNativeClipboard(text);
    return true;
  } catch {
    return false;
  }
}

/** The right-click menu of a session: its join link, when this backend has one. */
const copyEntries = (link: string | null, problem: string | null): MenuEntry[] => [
  {
    kind: "action",
    id: "copy-link",
    label: "Copy join link",
    disabled: !link,
    reason: problem ?? NO_LINK,
  },
];

const copyLink = (link: string | null) => {
  if (link) void copy(link);
};

const ROW = "flex min-h-row items-center gap-m px-m";

/** A quiet, left-aligned action row of the sidebar; `children` is its label. */
function Action({
  icon,
  className = "",
  children,
  ...rest
}: { icon?: IconName } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type">) {
  return (
    <button type="button" className={`${QUIET} text-left ${className}`} {...rest}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

/** A selectable link with a copy button, or the reason there is none. */
function CopyableLink({
  link,
  problem,
  fallback,
  label,
  copyLabel,
  cursorId,
  children,
}: {
  children?: ReactNode;
  link: string | null;
  problem: string | null;
  fallback: string;
  label: string;
  copyLabel: string;
  cursorId: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="@container flex min-w-0 flex-col gap-xs">
      <div className="flex flex-wrap items-center gap-s">
        <span className="mr-auto text-aside font-medium">{label}</span>
        <Button
          size="small"
          icon={copied ? "check" : "copy"}
          label={copyLabel}
          data-cursor-id={cursorId}
          aria-describedby={link ? undefined : "no-join-link"}
          disabled={!link}
          onClick={() => {
            if (link) void copy(link).then(setCopied);
          }}
        />
        {children}
      </div>
      {link ? (
        <input
          readOnly
          aria-label={label}
          value={link}
          onFocus={(event) => event.currentTarget.select()}
          className={`${FIELD} min-w-0 w-full text-small`}
        />
      ) : (
        <span id="no-join-link" className="min-w-0 flex-1 break-words text-muted">
          {problem ?? fallback}
        </span>
      )}
    </div>
  );
}

/** One-click Owner remote access: opens the LAN listener and provides a copyable Owner link. */
function RemoteAccessPanel({
  remote,
  apply,
  onFailure,
}: {
  remote: RemoteAccessState;
  apply: (next: RemoteAccessState) => void;
  onFailure: (reason: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);

  const update = async (action: RemoteAccessAction) => {
    if (busy) return;
    setBusy(true);
    try {
      const answer = await ask("POST /api/remote-access", { request: { action } });
      if (answer.ok) {
        apply(answer.value);
        onFailure(null);
      } else {
        onFailure(reasonOf(answer.error));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Remote access" className="flex flex-col gap-xs">
      {remote.controllable && (
        <div className="min-h-row px-m flex items-center" data-cursor-id="sessions:remote-toggle">
          <div className="flex-1">
            <Switch
              label="Allow remote access"
              checked={remote.enabled}
              onChange={(on) => void update(on ? "enable" : "disable")}
            />
          </div>
        </div>
      )}
      {remote.link && (
        <CopyableLink
          link={remote.link}
          problem={null}
          fallback=""
          label="Remote access link"
          copyLabel="Copy remote access link"
          cursorId="sessions:remote-copy"
        >
          {remote.controllable && !remote.configured && (
            <Button
              icon="rotate-cw"
              label="Regenerate remote access link"
              data-cursor-id="sessions:remote-regenerate"
              disabled={busy}
              onClick={() => void update("regenerate")}
            />
          )}
        </CopyableLink>
      )}
      {remote.problem && (
        <div className="px-m">
          <Refusal reason={remote.problem} />
        </div>
      )}
    </section>
  );
}

/** The sidebar's Sessions view: this window's Session and who is in it, how to connect elsewhere, and the server's other Sessions to continue. */
export function SessionsView() {
  const { state, attached, session, sharing, pluginViews, attach, leave } = useSession();
  const command = useCommand();
  const { you, participants } = useParticipants();
  const granted = useAccess().owner;
  const owner = state === "owner";
  const unshared = state === "none";
  const others = useServerSessions(granted && !owner).filter((other) => other.id !== session?.id);
  const { value: remote, apply: applyRemote } = useResource(
    ["sessions"],
    granted ? "GET /api/remote-access" : null,
  );
  const hasRemote = Boolean(granted && remote && (remote.controllable || remote.link));
  const [tab, setTab] = useState<SessionsTab>("Session");
  const panelId = useId();
  const activeTab: SessionsTab = hasRemote ? tab : "Session";
  const bridge = window.axDevilWindow;
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const report = (error: unknown) =>
    setFailure(error instanceof Error ? error.message : String(error));
  const control = (change: ControlCommand) =>
    command({ type: "control", control: change }).then(() => setFailure(null), report);
  const link = session?.link ?? null;
  const participantCount = !unshared && participants.length > 0 ? participants.length : undefined;

  return (
    <>
      {hasRemote && remote && (
        <Tabs
          label="Sessions"
          tabs={SESSION_TABS}
          value={activeTab}
          onChange={setTab}
          panelId={panelId}
          counts={{ Session: participantCount }}
          active={{ "Remote access": remote.enabled }}
        />
      )}
      <div id={panelId} role={hasRemote ? "tabpanel" : undefined} className="flex flex-col gap-m">
        {activeTab === "Remote access" && remote ? (
          <RemoteAccessPanel remote={remote} apply={applyRemote} onFailure={setFailure} />
        ) : (
          <>
            {(granted || !unshared) && (
              <section aria-label="Session" className="flex flex-col gap-xs">
                {unshared && (
                  <Action
                    icon="users"
                    data-cursor-id="sessions:start"
                    onClick={() => void control({ type: "share", access: "watch" })}
                  >
                    Start sharing
                  </Action>
                )}
                {owner && (
                  <Action
                    icon="x"
                    data-cursor-id="sessions:stop"
                    onClick={() => void control({ type: "stop" })}
                  >
                    Stop sharing
                  </Action>
                )}
                {(state === "guest" || attached) && (
                  <Action icon="x" data-cursor-id="sessions:leave" onClick={leave}>
                    Leave
                  </Action>
                )}
                {owner && (
                  <>
                    <CopyableLink
                      link={link}
                      problem={session?.linkProblem ?? null}
                      fallback={NO_LINK}
                      label="Join link"
                      copyLabel="Copy join link"
                      cursorId="sessions:copy"
                    >
                      {link && (
                        <Button
                          icon="rotate-cw"
                          label="Regenerate link"
                          data-cursor-id="sessions:regenerate"
                          onClick={() => void control({ type: "regenerateLink" })}
                        />
                      )}
                    </CopyableLink>
                    <div className="my-s flex flex-col gap-s">
                      <Checkbox
                        leading
                        label="Let guests explore on their own"
                        checked={sharing !== null && sharing !== "watch"}
                        onChange={(explore) =>
                          void control({ type: "setAccess", access: explore ? "explore" : "watch" })
                        }
                        data-cursor-id="sessions:explore"
                        className="min-h-row text-aside"
                      />
                      <Checkbox
                        leading
                        label="Let guests view plugins"
                        checked={pluginViews}
                        onChange={(enabled) => void control({ type: "setPluginViews", enabled })}
                        data-cursor-id="sessions:plugins"
                        className="min-h-row text-aside"
                      />
                    </div>
                  </>
                )}
                {!unshared && (
                  <ul className="m-0 flex list-none flex-col p-0">
                    {participants.map((participant) => (
                      <li key={participant.id} className={ROW}>
                        <span
                          aria-hidden
                          data-swatch
                          className="size-icon shrink-0 rounded-full"
                          style={{ background: presenceColor(participant.color) }}
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {participant.name}
                          {participant.id === you && <span className="text-muted"> (you)</span>}
                        </span>
                        {participant.mode === "exploring" && <Chip>Exploring</Chip>}
                        {participant.role === "owner" && (
                          <span
                            role="img"
                            aria-label="Owner"
                            title="Owner"
                            className="flex text-muted"
                          >
                            <Icon name="crown" />
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            {unshared && bridge?.connect && (
              <Action
                icon="plug"
                data-cursor-id="sessions:connect"
                onClick={() => setConnecting(true)}
              >
                Connect to server
              </Action>
            )}
            {unshared && bridge?.disconnect && (
              <Action
                icon="plug"
                data-cursor-id="sessions:disconnect"
                onClick={() => void bridge.disconnect?.().catch(report)}
              >
                Disconnect
              </Action>
            )}
            {others.length > 0 && (
              <section aria-label="Other sessions" className="flex flex-col gap-xs">
                <SectionCaption heading="Other sessions" count={others.length} />
                <ul className="m-0 flex list-none flex-col p-0">
                  {others.map((other) => {
                    const name = `Session ${other.id.slice(0, SHORT_ID)}`;
                    return (
                      <li key={other.id}>
                        <ContextMenu
                          entries={copyEntries(other.link ?? null, other.linkProblem ?? null)}
                          onSelect={() => copyLink(other.link ?? null)}
                        >
                          <div
                            data-cursor-id={`session:${other.id}`}
                            className="flex min-h-row flex-wrap items-center gap-s py-xs"
                          >
                            <span className="min-w-title-least flex-auto truncate" title={name}>
                              {other.id.slice(0, SHORT_ID)}
                            </span>
                            <span
                              className="flex items-center gap-s text-muted"
                              title="Participants"
                            >
                              <Icon name="users" />
                              {other.participants}
                            </span>
                            <Action
                              aria-label={`Continue ${name}`}
                              data-cursor-id={`session:${other.id}:attach`}
                              onClick={() => attach(other.id).then(() => setFailure(null), report)}
                            >
                              Continue
                            </Action>
                          </div>
                        </ContextMenu>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
      {failure && (
        <div className="px-m">
          <Refusal reason={failure} />
        </div>
      )}
      {connecting && <ConnectDialog onClose={() => setConnecting(false)} />}
    </>
  );
}
