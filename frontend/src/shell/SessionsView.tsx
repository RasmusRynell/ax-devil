import { useEffect, useState, type ButtonHTMLAttributes } from "react";
import { useAccess } from "../client/access";
import type { ControlCommand, SessionSummary } from "../generated/api";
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
import { presenceColor } from "../session/Presence";
import { useCommand, useParticipants, useSession } from "../session/session";
import { ConnectDialog } from "./ConnectDialog";

const COPIED_MS = 1500;
/** How much of a Session's id names it in the list, which has no other name to show. */
const SHORT_ID = 6;
/** What a session without a join link says when the backend did not say why. */
const NO_LINK = "No join link";

/** The Sessions of this backend, current while `enabled`; empty when there is none or the list is unavailable. */
function useServerSessions(enabled: boolean): readonly SessionSummary[] {
  // The list depends on Full access too, which follows a setting. A failed read keeps the last list.
  const { value } = useResource(["sessions", "settings"], enabled ? "GET /api/sessions" : null);
  return value ?? [];
}

/** Puts `text` on the clipboard; false where the page may not (an insecure origin), so the caller can fall back. */
async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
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

/** The join link, selectable, with the button that copies it; the reason there is none when there is none. */
function JoinLink({ link, problem }: { link: string | null; problem: string | null }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      {link ? (
        <input
          readOnly
          aria-label="Join link"
          value={link}
          onFocus={(event) => event.currentTarget.select()}
          className={`${FIELD} min-w-0 flex-1`}
        />
      ) : (
        <span id="no-join-link" className="min-w-0 flex-1 break-words text-muted">
          {problem ?? NO_LINK}
        </span>
      )}
      <Button
        icon={copied ? "check" : "copy"}
        label="Copy join link"
        data-cursor-id="sessions:copy"
        aria-describedby={link ? undefined : "no-join-link"}
        disabled={!link}
        onClick={() => {
          if (link) void copy(link).then(setCopied);
        }}
      />
    </>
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
  const bridge = window.axDevilWindow;
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const report = (error: unknown) =>
    setFailure(error instanceof Error ? error.message : String(error));
  const control = (change: ControlCommand) =>
    command({ type: "control", control: change }).then(() => setFailure(null), report);
  const link = session?.link ?? null;

  return (
    <>
      {(granted || !unshared) && (
        <section aria-label="Session" className="flex flex-col gap-xs">
          <SectionCaption
            heading="Session"
            count={!unshared && participants.length > 0 ? participants.length : undefined}
          />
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
              <div className={ROW}>
                <JoinLink link={link} problem={session?.linkProblem ?? null} />
                {link && (
                  <Button
                    icon="rotate-cw"
                    label="Regenerate link"
                    data-cursor-id="sessions:regenerate"
                    onClick={() => void control({ type: "regenerateLink" })}
                  />
                )}
              </div>
              <Checkbox
                label="Let guests explore on their own"
                checked={sharing !== null && sharing !== "watch"}
                onChange={(explore) =>
                  void control({ type: "setAccess", access: explore ? "explore" : "watch" })
                }
                data-cursor-id="sessions:explore"
                className="min-h-row px-m"
              />
              <Checkbox
                label="Let guests view plugins"
                checked={pluginViews}
                onChange={(enabled) => void control({ type: "setPluginViews", enabled })}
                data-cursor-id="sessions:pluginViews"
                className="min-h-row px-m"
              />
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
                    <span role="img" aria-label="Owner" title="Owner" className="flex text-muted">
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
        <Action icon="plug" data-cursor-id="sessions:connect" onClick={() => setConnecting(true)}>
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
      {failure && (
        <div className="px-m">
          <Refusal reason={failure} />
        </div>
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
                    <div data-cursor-id={`session:${other.id}`} className={ROW}>
                      <span className="min-w-0 flex-1 truncate">{name}</span>
                      <span className="flex items-center gap-s text-muted" title="Participants">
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
      {connecting && <ConnectDialog onClose={() => setConnecting(false)} />}
    </>
  );
}
