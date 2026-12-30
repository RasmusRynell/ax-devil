import { ACTIONS, matchingDetails, type Row, type Shown } from "../live/rows";
import { MARK_COLOR, type Placed, type RowButton } from "./tree/TreeList";

/**
 * A section's rows as its tree walks them: the shown ones, with those under an unfolded row (a search unfolds all).
 * Only the row whose info a click opened has its info lines.
 */
export function placeLive(
  shown: readonly Shown[],
  ctx: {
    folded: ReadonlyMap<string, boolean>;
    query: string;
    info: string | null;
    mayAct: boolean;
  },
): Placed<Row>[] {
  const place = (
    row: Row,
    level: number,
    parent: string | null,
    expanded: boolean | null,
    position: number,
    siblings: number,
  ): Placed<Row> => {
    const { camera, found } = row.subject;
    const buttons: RowButton[] = [];
    const child =
      camera && row.children.length === 1 && expanded === false ? row.children[0] : undefined;
    if (child?.action) {
      const first = ACTIONS[child.action];
      if (first.icon)
        buttons.push({
          id: "stream",
          icon: first.icon,
          label: first.menu,
          disabled: !ctx.mayAct,
          plain: true,
        });
    }
    const action = row.action && ACTIONS[row.action];
    if (row.action && action?.icon)
      buttons.push({
        id: row.action,
        icon: action.icon,
        label: action.tip || action.menu,
        disabled: !ctx.mayAct,
        plain: !found,
        text: Boolean(found),
      });
    if (found && !action)
      buttons.push({
        id: "menu",
        icon: "ellipsis",
        label: `Actions for ${row.label}`,
        disabled: false,
        plain: true,
      });
    const address = camera && camera.address !== row.label ? camera.address : "";
    const detail = found ? row.aside : camera ? address || row.aside : row.detail;
    const lines = row.id === ctx.info ? row.info : matchingDetails(row, ctx.query);
    const warning = child?.detailWarning ? child.detail : "";
    const status = address && !warning ? row.aside : "";
    return {
      key: row.id,
      parent,
      expanded,
      level,
      position,
      siblings,
      row,
      can: {
        edit: ctx.mayAct && row.menu.includes("edit"),
        remove: true,
        info: true,
        menu: row.menu.length > 0,
      },
      look: {
        label: row.label,
        mark: { icon: row.mark.icon, className: MARK_COLOR[row.mark.color] },
        tag: row.tag,
        detail,
        detailEnd: status,
        detailWarning: row.detailWarning,
        lines: [
          ...new Set([
            ...(warning && warning !== detail ? [warning] : []),
            ...lines.filter((line) => line !== detail && line !== status),
          ]),
        ],
        title: [row.label, address, row.title].filter(Boolean).join("\n"),
        picture: row.thumbnail,
        dim: row.dim,
        open: row.active,
        buttons,
      },
    };
  };
  return shown.flatMap(({ row, children }, at) => {
    const expanded =
      children.length > 0
        ? !(ctx.folded.get(row.id) ?? (!ctx.query.trim() && row.children.length === 1))
        : null;
    return [
      place(row, 1, null, expanded, at + 1, shown.length),
      ...(expanded
        ? children.map((child, index) =>
            place(child.row, 2, row.id, null, index + 1, children.length),
          )
        : []),
    ];
  });
}
