import { SETTINGS } from "../generated/settings";
import type { Row } from "./SettingField";
import type { AgentRequest } from "../client/windowBridge";
import type { LocatedStep } from "./agentInput";

/** Credentials and saved logins never become targets. */
export function privateSetting(row: Row) {
  return row.secret || row.kind.type === "records";
}

function pages() {
  return document.querySelector<HTMLElement>(
    'dialog[open] [role=tablist][aria-label="Settings pages"]',
  );
}

/** Follow the visible path to a field. Look up each control only after the previous click has painted. */
export function settingPath({ setting, caption }: Extract<AgentRequest, { name: "show_setting" }>) {
  const available = SETTINGS.filter((row) => row.page && !privateSetting(row));
  const query = setting.trim().toLowerCase();
  const matches = available.filter((row) => row.label.toLowerCase().includes(query));
  const row =
    matches.find((row) => row.label.toLowerCase() === query) ??
    (matches.length === 1 ? matches[0] : undefined);
  if (!row?.page)
    return {
      error: "Choose one available setting by label.",
      settings: (matches.length ? matches : available).map((item) => item.label),
    };
  const page = row.page;
  const direction =
    row.key === "ui.agent_speed"
      ? "Drag left to slow down or right to speed up. Choose OK to save."
      : undefined;
  const steps: LocatedStep[] = [];
  const tab = () =>
    [...(pages()?.querySelectorAll<HTMLElement>("[role=tab]") ?? [])].find(
      (node) => node.innerText === page,
    ) ?? null;
  if (!pages())
    steps.push({
      action: "activate",
      caption: "Open Settings",
      locate: () => document.querySelector<HTMLElement>('[data-cursor-id="title:settings"]'),
    });
  steps.push({ action: "activate", caption: `Choose ${page}`, locate: tab });
  steps.push({
    action: "highlight",
    caption: caption ?? direction ?? row.label,
    locate: () => {
      const field = pages()
        ?.closest("dialog")
        ?.querySelector(`[role=tabpanel] [data-agent-setting="${row.key}"]`);
      return (
        field?.querySelector<HTMLElement>(
          "[role=radiogroup],label:has(input[type=checkbox]),input:not([type=hidden],[type=password]),button,select,textarea",
        ) ?? null
      );
    },
  });
  return { steps, page, setting: row.label, hint: direction ?? row.description };
}
