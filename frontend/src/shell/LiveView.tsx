import { useMemo, useRef, useState } from "react";
import { useAccess } from "../client/access";
import { writeClipboard } from "../client/clipboard";
import type { LiveConnection, NewLiveWire } from "../generated/api";
import { camerasOf, type AddSeed } from "../live/cameras";
import { useLoginChecks } from "../live/checks";
import { cameraInformation, informationOf, networkCameraInformation } from "../live/information";
import { useNetwork, ORDERS, type Order } from "../live/network";
import {
  facetKey,
  offeredFacets,
  sectionsOf,
  viewsOf,
  type Row,
  type RowAction,
} from "../live/rows";
import { useSettings } from "../client/settings";
import { useCan, useCommand, useDoc, useSessionId } from "../session/session";
import { useShow, useShownItems } from "../viewer/useViewers";
import { CameraInspector } from "./CameraInspector";
import { useItemDialogs } from "./ItemDialogs";
import { useKept } from "../kit/keptState";
import { withKey } from "../kit/sets";
import { SourceToolbar } from "./SourceToolbar";
import type { MenuEntry } from "../kit/Menu";
import { QUIET } from "../kit/look";
import { useRowActions } from "./useRowActions";
import { useSourcePanes } from "./OpenPanes";
import { LiveTree } from "./LiveTree";
import { ScanSettings } from "./ScanSettings";
import { Refusal } from "../kit/Refusal";

const NO_FACETS: ReadonlySet<string> = new Set();

/**
 * The sidebar's Live view: a search with Sort and Filter, the workspace's cameras with their streams, and, for whoever
 * may use this machine's network, the cameras a scan found that the workspace does not hold, with the scan's settings
 * under them. Nothing connects until Start, which opens the stream's viewer; Stop closes it. Add on a found camera adds
 * its stream with the login the scan signed in with, which stays on the backend, and starts it; `onAdd` opens the Add
 * Live Stream dialog from a seed.
 */
export function LiveView({ onAdd }: { onAdd: (seed: AddSeed) => void }) {
  const scans = useAccess().owner;
  const actions = useRowActions();
  const panes = useSourcePanes(actions);
  const session = useSessionId();
  const ownerSession = scans ? session : null;
  const mayAct = useCan("content");
  const { values } = useSettings();
  const items = useDoc()?.workspace.items;
  const command = useCommand();
  const show = useShow();
  const { snapshot, epoch, connected } = useNetwork(scans);
  const reported = actions.statuses;
  const viewed = useShownItems();
  // What the user set up stays while the window shows another view or hides the sidebar.
  const [query, setQuery] = useKept("live:query", "");
  const [order, setOrder] = useKept<Order>("live:order", "address");
  const [hidden, setHidden] = useKept("live:facets", NO_FACETS);
  const [problem, setProblem] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState<{
    name: string;
    connection: LiveConnection;
  } | null>(null);
  const { edit, inform, dialogs } = useItemDialogs();
  // How each stream resolved, which keeps it under its camera while it resolves again or fails.
  const known = useRef(new Map<string, NewLiveWire>());

  const cameras = useMemo(() => {
    for (const item of items ?? [])
      if (item.resolution.status === "Resolved" && item.resolution.content.kind === "LiveVideo") {
        const { recipe } = item.resolution.content;
        if (recipe) known.current.set(item.id, recipe);
      }
    return camerasOf(items ?? [], known.current);
  }, [items]);
  const checks = useLoginChecks(
    cameras,
    values["scan.sign_in"] !== false ? ownerSession : null,
    snapshot?.scan ?? 0,
  );
  const sections = useMemo(
    () =>
      sectionsOf({
        cameras,
        found: snapshot?.rows ?? [],
        scanned: snapshot !== null && (snapshot.scan > 0 || snapshot.scanning),
        reported,
        checks,
        session: ownerSession,
        viewed,
        order,
      }),
    [cameras, snapshot, reported, checks, ownerSession, viewed, order],
  );
  const views = useMemo(() => viewsOf(sections, query, hidden), [sections, query, hidden]);
  const facets = useMemo(() => offeredFacets(sections, hidden), [sections, hidden]);
  const noMatches =
    query.trim() !== "" &&
    !views.some(({ shown, filteredOut }) => shown.length > 0 || filteredOut > 0);

  const attempt = (work: Promise<unknown>) =>
    work.then(
      () => setProblem(null),
      (error: unknown) => setProblem(error instanceof Error ? error.message : String(error)),
    );
  const act = (row: Row, action: RowAction) => {
    const { item, camera, like, found } = row.subject;
    // Start opens beside the open viewers, never in place of one; a stream already in a pane is brought forward.
    if (action === "start" && item)
      void attempt(show(item, undefined, { side: true, reuse: true }));
    else if (action === "stop" && item)
      void attempt(command({ type: "content", command: { type: "closeViewer", item } }));
    else if (action === "addStream") onAdd(found ? { found } : { like });
    else if (action === "add" && found)
      void attempt(
        command({
          type: "content",
          command: {
            type: "addItems",
            items: [{ type: "Live", found: found.address }],
            open: true,
          },
        }),
      );
    else if (action === "copyAddress") {
      const address = camera?.address ?? found?.address;
      if (address) void writeClipboard(address);
    } else if (action === "remove" && item)
      void attempt(command({ type: "content", command: { type: "remove", item } }));
    else if (action === "information") {
      if (item) {
        const owner = sections[0]?.rows.find((parent) =>
          parent.children.some((child) => child.id === item),
        );
        const stream = cameras.flatMap((entry) => entry.streams).find(({ id }) => id === item);
        if (stream) inform(informationOf(stream, checks.get(item) ?? owner?.scan ?? null));
      } else if (camera) inform(cameraInformation(camera, row.scan));
      else if (found) inform(networkCameraInformation(found));
    } else if (action === "inspect" && camera && like && ownerSession) {
      const recipe = camera.streams.find(({ id }) => id === like)?.recipe;
      // The backend signs in with the login saved with `like`; none reaches the window.
      if (recipe) {
        const { host, protocol, port } = recipe;
        setInspecting({
          name: camera.name,
          connection: { host, protocol, port, like: { session: ownerSession, item: like } },
        });
      }
    } else if (action === "edit" && item) {
      const stored = items?.find(({ id }) => id === item);
      if (stored) edit(stored);
    }
  };
  /** Enter or a double click: a stream that can start or stop starts, else comes to the front. */
  const open = (row: Row) => {
    if (mayAct && (row.menu.includes("start") || row.menu.includes("stop"))) act(row, "start");
  };
  const remove = (row: Row) => {
    if (mayAct && row.menu.includes("remove")) act(row, "remove");
  };
  const filters: MenuEntry[] = facets.flatMap((facet, at) => [
    ...(facet.group === facets[at - 1]?.group
      ? []
      : [{ kind: "heading" as const, label: facet.group }]),
    { kind: "check" as const, id: facetKey(facet), label: facet.value },
  ]);
  const excluded = views.reduce((sum, view) => sum + view.filteredOut, 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SourceToolbar
        addLive={() => onAdd({})}
        orders={ORDERS}
        query={query}
        onQuery={setQuery}
        order={order}
        onOrder={setOrder}
        filters={filters}
        checked={facets.map(facetKey).filter((key) => !hidden.has(key))}
        filtered={hidden.size > 0}
        onFilter={(key) => setHidden((now) => withKey(now, key, !now.has(key)))}
      />
      {hidden.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-xs text-small">
          <span className="text-muted">{excluded} hidden</span>
          <button
            type="button"
            className={`${QUIET} text-accent`}
            onClick={() => setHidden(NO_FACETS)}
          >
            Clear filters
          </button>
        </div>
      )}
      {noMatches && <p className="m-0 px-m pt-s text-small text-muted">No matches</p>}
      {problem && (
        <div className="px-m pt-s">
          <Refusal reason={problem} />
        </div>
      )}
      <LiveTree
        key={query.trim()}
        views={views}
        query={query}
        panes={panes}
        actions={actions}
        mayAct={mayAct}
        onOpen={open}
        onRemove={remove}
        onAct={act}
      />
      {scans && <ScanSettings snapshot={snapshot} epoch={epoch} connected={connected} />}
      {dialogs}
      {actions.problem && <Refusal reason={actions.problem} />}
      {actions.dialogs}
      {panes.menu.popup}
      {inspecting && <CameraInspector {...inspecting} onClose={() => setInspecting(null)} />}
    </div>
  );
}
