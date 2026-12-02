import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { ask, type Answer, type ReadKey } from "./ask";
import type { ErrorWire, Topic } from "../generated/api";
import type { Routes } from "../generated/routes";

/** How long a failed read waits before it is tried again, one entry per retry. */
const RETRY_MS = [1000, 2000, 4000];

/** The revision of each topic the backend last announced on the Session connection. */
class Revisions {
  #held = new Map<Topic, number>();
  #listeners = new Set<() => void>();
  #notices = 0;
  #backends = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** What the topics were last announced as, in one text; `undefined` while none has been. */
  key = (topics: readonly Topic[]): string | undefined => {
    const held = topics.map((topic) => this.#held.get(topic));
    return held.every((revision) => revision === undefined) ? undefined : held.join(",");
  };

  /** How many notices came, repeats included: a repeated revision is how a reconnect asks a failed read to retry. */
  notices = (): number => this.#notices;

  /** Changes when a new connection starts, across which revisions are not ordered (a backend may have restarted). */
  backends = (): number => this.#backends;

  set = (topic: Topic, revision: number, fresh: boolean): void => {
    if (fresh) this.#backends += 1;
    this.#held.set(topic, revision);
    this.#notices += 1;
    this.#listeners.forEach((listener) => listener());
  };
}

const RevisionsContext = createContext<Revisions | null>(null);

/** Holds what the backend announced as changed, for the `useResource` hooks below it and the Session connection that reports it. */
export function ChangesProvider({ children }: { children: ReactNode }) {
  const [revisions] = useState(() => new Revisions());
  return <RevisionsContext value={revisions}>{children}</RevisionsContext>;
}

/**
 * Where the Session connection reports each `Changed` notice, and whether it is the first of its connection; `null`
 * outside a `ChangesProvider`.
 */
export function useNoticeSink(): ((topic: Topic, revision: number, fresh: boolean) => void) | null {
  return useContext(RevisionsContext)?.set ?? null;
}

const never = () => () => {};

/** Why a read failed: the `ErrorWire` a reader throws, else the error's own message as an `Internal` one. */
export const refusalOf = (error: unknown): ErrorWire =>
  typeof error === "object" && error !== null && "code" in error
    ? (error as ErrorWire)
    : {
        code: "Internal",
        params: {},
        reason: error instanceof Error ? error.message : String(error),
      };

/** Asks the backend and reads the answer; a failure is thrown as the `ErrorWire` the backend sent. */
async function readJson<K extends ReadKey>(
  key: K,
  signal: AbortSignal,
): Promise<Routes[K]["response"]> {
  const answer = (await ask(key as ReadKey, { signal })) as Answer<Routes[K]["response"]>;
  if (answer.ok) return answer.value;
  throw answer.error;
}

type Read<T> = (key: ReadKey, signal: AbortSignal) => Promise<T>;

interface Options<T> {
  /** Reads the answer of the route; the default is `ask`, which throws the backend's `ErrorWire`. */
  read?: Read<T>;
  /**
   * The revision a value already reflects, for an answer that carries its own (of the first of `topics`): a notice of
   * that revision asks for nothing while no other topic changed since the last read, and `apply` ignores a value with
   * a lower one.
   */
  revisionOf?: (value: T) => number;
}

/** What `useResource` gives. */
export interface Resource<T> {
  /** The last answer; `undefined` until there is one, and while `key` is `null`. */
  value: T | undefined;
  /** Why the last read failed, until one succeeds; the last value stays. */
  error: unknown;
  /**
   * Shows a value the caller got elsewhere (a save's answer) instead of any read still pending, which it drops. A
   * resource without `revisionOf` reads again afterwards, since the value may be older than what the backend holds.
   */
  apply: (value: T) => void;
  /** Reads again now. */
  reload: () => void;
}

interface Held {
  key: ReadKey;
  /** What the topics were announced as when the read started, and the revision the answer itself carries. */
  started: string | undefined;
  own: number | undefined;
  /** What the topics after the first were announced as when the last read started. */
  others: string | undefined;
  /** The connection the answer was read or applied under. */
  backend: number;
}

const reflects = (
  held: Held | null,
  key: ReadKey,
  noticed: string | undefined,
  first: string | undefined,
  others: string | undefined,
): boolean =>
  held?.key === key &&
  (held.started === noticed || (String(held.own) === first && held.others === others));

/**
 * The answer of `key`, read when the component mounts or `key` changes and again whenever the backend announces
 * another revision of any of `topics` (also after a reconnect, and a restarted backend counts as one), so a topic
 * is named for every input of the answer. A notice that comes while a read runs lets it finish and asks once more.
 * A failed read is tried again after 1, 2 and 4 seconds, and by the next notice, repeated or not. `key` is `null`
 * while the answer is not wanted.
 */
export function useResource<K extends ReadKey, T = Routes[K]["response"]>(
  topics: Topic | readonly Topic[],
  key: K | null,
  given: Options<T> = {},
): Resource<T> {
  const revisions = useContext(RevisionsContext);
  const names = typeof topics === "string" ? [topics] : topics;
  const first = names[0];
  const noticed = useSyncExternalStore(revisions?.subscribe ?? never, () => revisions?.key(names));
  const notices = useSyncExternalStore(revisions?.subscribe ?? never, () => revisions?.notices());
  const [shown, setShown] = useState<{ key: ReadKey | null; value?: T; error?: unknown }>({
    key: null,
  });
  const held = useRef<Held | null>(null);
  const running = useRef<{ key: ReadKey; request: AbortController } | null>(null);
  const retry = useRef<{ timer?: ReturnType<typeof setTimeout>; attempt: number }>({ attempt: 0 });
  const newest = useRef(noticed);
  const rest = useRef(names.slice(1));
  const options = useRef(given);
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    newest.current = noticed;
    options.current = given;
    rest.current = names.slice(1);
  });

  const stop = useCallback(() => {
    clearTimeout(retry.current.timer);
    running.current?.request.abort();
    running.current = null;
  }, []);

  const begin = useCallback(
    (key: ReadKey, retrying = false) => {
      stop();
      if (!retrying) retry.current.attempt = 0;
      const request = new AbortController();
      running.current = { key, request };
      const started = newest.current;
      const others = revisions?.key(rest.current);
      const { read = readJson as Read<T>, revisionOf } = options.current;
      read(key, request.signal).then(
        (value) => {
          if (request.signal.aborted) return;
          running.current = null;
          const own = revisionOf?.(value);
          held.current = { key, started, own, others, backend: revisions?.backends() ?? 0 };
          setShown({ key, value });
          // Notices that came during the read: one more for the newest.
          if (newest.current !== started) begin(key);
        },
        (error: unknown) => {
          if (request.signal.aborted) return;
          running.current = null;
          setShown((now) => ({ key, value: now.key === key ? now.value : undefined, error }));
          const wait = RETRY_MS[retry.current.attempt++];
          if (wait !== undefined) retry.current.timer = setTimeout(() => begin(key, true), wait);
        },
      );
    },
    [revisions, stop],
  );

  useEffect(() => {
    if (key === null) {
      stop();
      held.current = null;
      return;
    }
    if (
      reflects(held.current, key, noticed, revisions?.key([first]), revisions?.key(rest.current)) ||
      running.current?.key === key
    )
      return;
    begin(key);
  }, [key, first, noticed, notices, reloads, revisions, begin, stop]);
  useEffect(() => stop, [stop]);

  const apply = useCallback(
    (value: T) => {
      if (key === null) return;
      const own = options.current.revisionOf?.(value);
      const backend = revisions?.backends() ?? 0;
      const now = held.current;
      // A save's answer that comes after a newer read is older than what is shown; revisions only order within a connection.
      if (own !== undefined && now?.key === key && now.backend === backend && own < (now.own ?? 0))
        return;
      stop();
      setShown({ key, value });
      // An answer with no revision of its own cannot be told from an older one, so it is shown but not trusted: the
      // newest is read once more. One with a revision is compared with what was announced.
      if (own === undefined) {
        held.current = null;
        begin(key);
        return;
      }
      held.current = { key, started: undefined, own, others: now?.others, backend };
      // A notice newer than the answer came while a read it replaced was running.
      if (Number(revisions?.key([first])) > own) begin(key);
    },
    [key, first, revisions, begin, stop],
  );
  const reload = useCallback(() => {
    held.current = null;
    stop();
    setReloads((count) => count + 1);
  }, [stop]);
  const current = shown.key === key ? shown : null;
  return { value: current?.value, error: current?.error, apply, reload };
}
