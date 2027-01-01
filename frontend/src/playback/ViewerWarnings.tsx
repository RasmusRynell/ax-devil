import { Icon } from "../kit/Icon";
import { NoticeList, noticeOf, type Notice } from "../kit/NoticeList";
import { Popover } from "../kit/Popover";
import type { LaneState } from "../lanes/lanes";

/** One warning count for the entry, including lanes hidden from the grid. */
export function ViewerWarnings({
  video,
  lanes,
  names,
}: {
  video: readonly string[];
  lanes: readonly LaneState[];
  names: ReadonlyMap<string, string>;
}) {
  const groups: { title: string; notices: Notice[] }[] = [];
  if (video.length) groups.push({ title: "Video", notices: video.map((problem) => ({ problem })) });
  for (const { label, status } of lanes) {
    if (status !== "plain" && status.status === "Ready" && status.warnings.length)
      groups.push({ title: names.get(label) ?? label, notices: status.warnings.map(noticeOf) });
  }
  const count = groups.reduce((total, group) => total + group.notices.length, 0);
  if (!count) return null;
  return (
    <div data-keeps-chrome="warnings" data-cursor-id="transport:warnings" className="flex shrink-0">
      <Popover
        onCanvas
        label={`${count} ${count === 1 ? "warning" : "warnings"}`}
        trigger={
          <span className="inline-flex items-center gap-xs text-small text-on-canvas-caution tabular-nums">
            <Icon name="triangle-alert" />
            {count}
          </span>
        }
        className="h-row justify-center px-s"
      >
        <div className="flex flex-col gap-m text-left">
          {groups.map(({ title, notices }, index) => (
            <section
              key={index}
              className="flex flex-col gap-s not-first:border-t not-first:border-line not-first:pt-m"
            >
              <h3 className="m-0 text-small font-semibold break-all text-muted">{title}</h3>
              <NoticeList notices={notices} />
            </section>
          ))}
        </div>
      </Popover>
    </div>
  );
}
