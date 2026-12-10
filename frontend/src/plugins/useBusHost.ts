import { useContext, useMemo, useRef } from "react";
import { apiFetch, failWith } from "../client/api";
import { ask } from "../client/ask";
import { isPluginCommand } from "../client/commands";
import { reasonOf } from "../client/errors";
import { chooseFile, chooseFolder, usePickPath } from "../client/pickPath";
import { useSettings } from "../client/settings";
import type { ErrorWire, PluginsInfo } from "../generated/api";
import { useCommand, useDoc, useSession } from "../session/session";
import type { BoundViewer } from "../viewer/bound";
import { useShow, useViewers } from "../viewer/useViewers";
import { BusRefusal, type BusHost, type Refusal } from "./busProtocol";
import {
  fetchEntitySnapshot,
  fetchSourceSnapshot,
  listWorkspaceSources,
  readErrorReason,
  refusalFromStatus,
  watchSceneSources,
} from "./busSources";
import { usePluginListing, visibleSettings } from "./listing";
import { RunCommandContext } from "./RunDialog";
import { streamTask } from "./tasks";

function refusalFromWire(error: ErrorWire): BusRefusal {
  const code: Refusal =
    error.code === "ContentNotFound" ||
    error.code === "FileNotFound" ||
    error.code === "UnknownHandler"
      ? "not_found"
      : error.code === "InvalidPath" || error.code === "InvalidRequest"
        ? "invalid"
        : error.code === "FileUnreadable" || error.code === "Forbidden"
          ? "refused"
          : "failed";
  return new BusRefusal(code, reasonOf(error));
}

/**
 * What fulfils a view's calls: the bound viewer's own actions and the routes the page already uses. The host
 * stays the same object while `target`, `capturing` and `onCapture` change, so a bus made once always acts on the
 * current ones.
 */
export function useBusHost(
  target: BoundViewer | undefined,
  capturing: boolean,
  onCapture: (capture: boolean) => void,
): BusHost {
  const command = useCommand();
  const doc = useDoc();
  const sessionId = useSession().session?.id ?? null;
  const { shortcuts } = useSettings();
  const run = useContext(RunCommandContext);
  const { active } = useViewers();
  const show = useShow();
  const listing = usePluginListing();
  const pickPath = usePickPath();
  const latest = useRef({ target, capturing, onCapture });
  latest.current = { target, capturing, onCapture };
  const used = useRef({
    command,
    doc,
    sessionId,
    shortcuts,
    run,
    show,
    front: active?.id,
    listing,
    pickPath,
  });
  used.current = {
    command,
    doc,
    sessionId,
    shortcuts,
    run,
    show,
    front: active?.id,
    listing,
    pickPath,
  };
  return useMemo<BusHost>(
    () => ({
      viewerSet(binding, set) {
        const { target: now, onCapture: capture } = latest.current;
        if (!now || now.item !== binding.item || now.entry !== binding.entry) return false;
        const { stream } = now;
        if (set.frame !== undefined) stream.seek(set.frame);
        if (set.playing === true) stream.play();
        else if (set.playing === false) stream.pause();
        if (set.select === null) stream.select(null);
        else if (set.select) {
          const lanes = stream.getSnapshot().lanes;
          const lane = lanes.findIndex(({ slot }) => slot === set.select?.slot);
          const source = lanes[lane]?.source;
          if (source == null) throw new Error("No such lane");
          stream.select({ lane, source, entity: set.select.entity });
        }
        if (set.capture !== undefined) capture(set.capture);
        return true;
      },
      async readScenes({ item, entry }, slot, from, count, signal) {
        const query = new URLSearchParams({
          item: item ?? "",
          entry: entry ?? "",
          slot,
          from: String(from),
          count: String(count),
        });
        const response = await apiFetch(`/api/lanes/scenes?${query}`, { signal });
        return response.ok ? response.text() : failWith(response);
      },
      setLane({ item }, slot, lane) {
        return used.current.command({
          type: "content",
          command: { type: "setDerivedLane", item: item ?? "", slot, lane },
        });
      },
      runTask: streamTask,
      runKey(binding, key, allowed) {
        const { target: now, capturing: held, onCapture: capture } = latest.current;
        if (!now || now.item !== binding.item || now.entry !== binding.entry) return;
        if (key === "Escape" && held) return capture(false);
        const { shortcuts: keys, run: runCommand, front } = used.current;
        const found = Object.keys(keys).find((id) => keys[id] === key && allowed(id));
        if (!found) return;
        // A plugin command is run on the viewer the view is bound to. A built-in one is the front viewer's, so a
        // key from a view bound to another viewer runs nothing rather than act on the front one.
        if (isPluginCommand(found))
          runCommand(found, { item: binding.item ?? undefined, entry: binding.entry ?? undefined });
        else if (now.viewer === front) runCommand(found);
      },
      setState(binding, plugin, values) {
        return used.current.command({
          type: "content",
          command: {
            type: "setViewState",
            plugin,
            values,
            epoch: binding.workspaceEpoch ?? 0,
          },
        });
      },
      async setSettings(plugin, patch) {
        const response = await apiFetch("/api/plugins/settings", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ plugin, values: patch, merge: true }),
        });
        if (!response.ok) return failWith(response);
        const updated = (await response.json()) as PluginsInfo;
        used.current.listing.apply(updated);
        const next = updated.plugins.find(
          ({ status }) => status.state === "loaded" && status.id === plugin,
        );
        return next?.status.state === "loaded"
          ? visibleSettings(next.status.settings, next.status.values)
          : {};
      },
      async pickFile(plugin, options, signal) {
        const pick = used.current.pickPath;
        if (!pick) throw new BusRefusal("refused", "File picking is not available");
        const request =
          options.mode === "folder"
            ? chooseFolder(options.title)
            : chooseFile(options.extensions ?? [], options.title);
        const path = await pick(request);
        if (path === null || signal.aborted) return null;
        const answer = await ask("POST /api/plugins/grants", {
          request: { plugin, path, kind: options.mode },
          signal,
        });
        if (!answer.ok) throw refusalFromWire(answer.error);
        return answer.value;
      },
      async listGrants(plugin, signal) {
        const answer = await ask("GET /api/plugins/grants/recent", {
          request: { plugin },
          signal,
        });
        if (!answer.ok) throw refusalFromWire(answer.error);
        return answer.value.grants;
      },
      async listGrant(plugin, grant, path, recursive, signal) {
        const answer = await ask("GET /api/plugins/grants/list", {
          request: { plugin, grant, path, recursive: recursive ? true : undefined },
          signal,
        });
        if (!answer.ok) throw refusalFromWire(answer.error);
        return answer.value;
      },
      async readGrant(plugin, options, signal) {
        const query = new URLSearchParams({ plugin, grant: options.grant });
        if (options.path !== undefined) query.set("path", options.path);
        if (options.offset !== undefined) query.set("offset", String(options.offset));
        if (options.length !== undefined) query.set("length", String(options.length));
        const response = await apiFetch(`/api/plugins/grants/read?${query}`, { signal });
        if (!response.ok) {
          throw refusalFromStatus(response.status, await readErrorReason(response));
        }
        const totalHeader = response.headers.get("x-total-size");
        if (options.encoding === "utf8") {
          const text = await response.text();
          const totalSize = totalHeader
            ? Number(totalHeader)
            : new TextEncoder().encode(text).length;
          return { text, totalSize };
        }
        const bytes = await response.arrayBuffer();
        const totalSize = totalHeader ? Number(totalHeader) : bytes.byteLength;
        return { bytes, totalSize };
      },
      listSources: () => listWorkspaceSources(used.current.doc?.workspace.items ?? []),
      async startSource(itemId) {
        const items = used.current.doc?.workspace.items ?? [];
        if (!items.some((candidate) => candidate.id === itemId)) {
          throw new BusRefusal("not_found", `Unknown source ${itemId}`);
        }
        try {
          await used.current.show(itemId, undefined, { reuse: true, side: true });
        } catch (err) {
          if (err instanceof BusRefusal) throw err;
          throw new BusRefusal("refused", err instanceof Error ? err.message : String(err));
        }
      },
      addLiveSource() {
        used.current.run("add-live-stream");
      },
      snapshotSource: (itemId, entry, signal) =>
        fetchSourceSnapshot(
          used.current.doc?.workspace.items ?? [],
          used.current.sessionId,
          itemId,
          entry,
          signal,
        ),
      entitySnapshot: (itemId, entry, entity, slot, signal) =>
        fetchEntitySnapshot(
          used.current.doc?.workspace.items ?? [],
          used.current.sessionId,
          itemId,
          entry,
          entity,
          slot,
          signal,
        ),
      watchScenes: watchSceneSources,
    }),
    [],
  );
}
