import {
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactEventHandler,
  type ReactNode,
} from "react";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import { Refusal } from "./Refusal";

type ModalCloseFocusClaim = () => boolean;
const modalCloseClaims = new Set<ModalCloseFocusClaim>();

/**
 * Registers a handler consulted after the last modal dialog closes. Returning `true` claims keyboard focus (for
 * instance for a viewer the dialog just opened) instead of restoring the element that opened the dialog.
 */
export function onModalCloseFocus(claim: ModalCloseFocusClaim): () => void {
  modalCloseClaims.add(claim);
  return () => void modalCloseClaims.delete(claim);
}

interface FrameProps {
  /** Use a plain body for tools with independent forms. */
  asForm?: boolean;
  title: ReactNode;
  /** The body, between the title and the footer. */
  children: ReactNode;
  /** The row of answer buttons, which stays in view while a body that can scroll does. */
  footer: ReactNode;
  /** The browser's Escape request, which the dialog turns into its own answer. */
  onCancel: ReactEventHandler<HTMLDialogElement>;
  /** Dismisses the dialog from its header close button. */
  onDismiss?: () => void;
  onSubmit?: (event: FormEvent) => void;
  /** Opens with the submit button focused, for a dialog with nothing to fill in, so Enter confirms. */
  focusSubmit?: boolean;
  /** The browser closed the dialog by itself. */
  onClose?: ReactEventHandler<HTMLDialogElement>;
}

/** The modal box shared by the kit's dialogs: opened on mount, titled, with a footer under the body. */
export function DialogFrame({
  asForm = true,
  title,
  children,
  footer,
  onCancel,
  onDismiss,
  onSubmit,
  focusSubmit = false,
  onClose,
}: FrameProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const Body = asForm ? "form" : "div";
  const titleId = useId();
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.open) {
      opener.current = document.activeElement as HTMLElement | null;
      element.showModal();
      // The browser picks the first control, the header's close button; a dialog with fields starts in them instead.
      if (document.activeElement?.parentElement === element.querySelector("h2")?.parentElement)
        element
          .querySelector<HTMLElement>("input:enabled, textarea:enabled, [role=combobox]:enabled")
          ?.focus();
    }
    return () => {
      // StrictMode replays effects while the node stays mounted. Wait for actual removal before closing;
      // a detached dialog cannot restore browser focus itself, so retain the original opener across replays.
      queueMicrotask(() => {
        if (element.isConnected) return;
        element.close();
        if (document.querySelector("dialog[open]")) return;
        let claimed = false;
        for (const claim of modalCloseClaims) {
          if (claim()) claimed = true;
        }
        if (claimed) {
          if (opener.current && document.activeElement === opener.current) opener.current.blur();
          return;
        }
        // Only restore focus to the opener when focus fell to the document; never steal it from a newly focused target.
        const current = document.activeElement;
        if (current === null || current === document.body || current === element) {
          opener.current?.focus();
        }
      });
    };
  }, []);
  useLayoutEffect(() => {
    if (focusSubmit) dialog.current?.querySelector<HTMLElement>("[type=submit]")?.focus();
  }, [focusSubmit]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      data-cursor-region="popup"
      onCancel={onCancel}
      onClose={onClose}
      className="m-auto open:flex open:flex-col max-h-[calc(100%-2*var(--spacing-xl))] short-dialog:max-h-[calc(100%-2*var(--spacing-xs))] min-w-[min(20rem,100%)] max-w-full overflow-auto rounded-popup border border-line-strong bg-popup p-0 text-fg shadow-popup backdrop:bg-scrim backdrop:backdrop-blur-[1px]"
    >
      {/* The footer (the form's last child) sits at the bottom of a dialog taller than its content. */}
      <Body
        onSubmit={onSubmit}
        className="[&>:last-child]:mt-auto flex min-h-0 flex-1 flex-col gap-l p-xl short-dialog:gap-s short-dialog:p-m"
      >
        <div className="flex items-center justify-between gap-m">
          <h2 id={titleId} className="m-0 min-w-0 truncate text-heading font-semibold">
            {title}
          </h2>
          {onDismiss && <IconButton icon="x" label="Dismiss" onClick={onDismiss} />}
        </div>
        {children}
        {footer}
      </Body>
    </dialog>
  );
}

/**
 * A dialog's refusal on the buttons' line, so a short error adds no height; where the dialog has a button of its own
 * at the left (`alone`), on a line of its own. In a short window a long one scrolls in a line's height, the one thing
 * that does, and only then is it a tab stop, so the keyboard can reach the rest of the text.
 */
function ErrorLine({ reason, alone }: { reason: string; alone: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setScrolls(element.scrollHeight > element.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    if (element.firstElementChild) watch.observe(element.firstElementChild);
    return () => watch.disconnect();
  }, [reason]);
  return (
    <div
      ref={box}
      data-scroll="variable"
      tabIndex={scrolls ? 0 : undefined}
      className={`min-w-0 ${alone ? "basis-full" : "flex-1"} [@media(max-height:20rem)]:max-h-row [@media(max-height:20rem)]:overflow-y-auto [@media(max-height:20rem)]:[&>p]:items-start`}
    >
      <Refusal reason={reason} />
    </div>
  );
}

interface Props {
  title: ReactNode;
  children: ReactNode;
  /**
   * Without it the dialog has no OK button: its body holds the submit button, and Enter clicks that. Returns false
   * when it found something missing that `incomplete` did not know, which is then treated like an incomplete OK.
   */
  onOk?: () => void | false;
  /** Without it the dialog has only OK, and Escape runs OK. */
  onCancel?: () => void;
  okLabel?: string;
  /** Opens with OK focused, for a dialog with nothing to fill in, so Enter confirms. */
  focusOk?: boolean;
  /** Extra buttons after OK, for a choice that Escape must not make. */
  footer?: ReactNode;
  /** A button at the left of the footer, apart from the answers, for an action on the dialog's own state. */
  footerStart?: ReactNode;
  /** While true, OK is disabled, so the action cannot run twice. */
  busy?: boolean;
  /**
   * While true, a required field is still empty: OK looks disabled but can be pressed, and click, Enter and Space run
   * `onIncomplete` instead of `onOk`, then move the focus to the first invalid control (`aria-invalid`) that can take
   * it. With none, the focus stays on OK, and the refusals, which are alerts, are still announced.
   */
  incomplete?: boolean;
  /** Shows what is missing, as a refusal at each empty required field; the dialog focuses the first one. */
  onIncomplete?: () => void;
  /** Short muted explanation shown in the footer when `incomplete` is true and no error is shown yet. */
  incompleteHint?: string;
  /** Why the dialog could not do what OK asked, over the buttons and outside the scrolling body. */
  error?: string | null;
}

/** A modal dialog with OK, then Cancel. Enter runs OK and Escape cancels; the browser traps focus inside. */
export function Dialog({
  title,
  children,
  onOk,
  onCancel,
  okLabel = "OK",
  footer,
  footerStart,
  focusOk = false,
  busy = false,
  incomplete = false,
  onIncomplete,
  incompleteHint,
  error,
}: Props) {
  const form = useRef<HTMLFormElement | null>(null);
  // Counts the presses that found something missing; the focus follows once the fields show it.
  const [missed, setMissed] = useState(0);
  useEffect(() => {
    // Out of reach are controls that are disabled or inside a page kept out of sight (`inert`, `hidden`, `aria-hidden`,
    // as `FormStack` hides its other pages); layout is not asked, which jsdom does not do.
    const reachable = (element: HTMLElement) =>
      !element.matches(":disabled") && !element.closest("[inert],[hidden],[aria-hidden=true]");
    if (missed)
      [...(form.current?.querySelectorAll<HTMLElement>("[aria-invalid=true]") ?? [])]
        .find(reachable)
        ?.focus();
  }, [missed]);
  return (
    <DialogFrame
      title={title}
      focusSubmit={focusOk}
      onSubmit={(event) => {
        event.preventDefault();
        form.current = event.currentTarget as HTMLFormElement;
        if (busy) return;
        if (incomplete) onIncomplete?.();
        if (incomplete || onOk?.() === false) setMissed((count) => count + 1);
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (onCancel) onCancel();
        else if (!busy) onOk?.();
      }}
      onDismiss={onCancel}
      footer={
        <div className="flex flex-wrap items-center gap-m border-t border-line pt-m">
          {error && <ErrorLine reason={error} alone={Boolean(footerStart)} />}
          {footerStart}
          <div className="ml-auto flex items-center gap-m">
            {incomplete && !error && incompleteHint && (
              <span className="text-small text-muted">{incompleteHint}</span>
            )}
            {onOk && (
              <Button type="submit" disabled={busy} aria-disabled={incomplete || undefined}>
                {okLabel}
              </Button>
            )}
            {footer}
            {onCancel && <Button onClick={onCancel}>Cancel</Button>}
          </div>
        </div>
      }
    >
      {children}
    </DialogFrame>
  );
}

/** The fields of a dialog: they scroll when the window is too small, and the title and buttons stay in view. */
export function DialogBody({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-l overflow-y-auto [@media(max-height:20rem)]:gap-s">
      {children}
    </div>
  );
}
