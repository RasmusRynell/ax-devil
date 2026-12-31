import { ICONS } from "../kit/icons";
import { viewerOverlays } from "../playback/renderer";

// Copy layout and text into an inert document. The only image sources are bundled icons and
// fresh overlay renders, so moving panes and unrecognized media cannot expose a frame.
const layout =
  `display visibility position inset z-index box-sizing width height min-width min-height
  max-width max-height margin padding border-width border-style border-color border-radius outline
  outline-offset box-shadow background-color color color-scheme opacity overflow text-overflow
  white-space overflow-wrap word-break font-family font-weight font-style font-size font-variant-numeric line-height
  letter-spacing text-align text-transform text-decoration text-shadow vertical-align direction
  flex flex-direction flex-wrap order gap align-items align-content align-self justify-content
  justify-items justify-self grid-template-columns grid-template-rows grid-auto-flow grid-area
  transform transform-origin translate scale rotate zoom appearance accent-color
  fill stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray`.split(/\s+/);
const icons = new Set(Object.values(ICONS).map((src) => `url("${src}")`));
const vectors = "svg,g,path,line,polyline,polygon,rect,circle,ellipse,text,tspan";
const geometry = "viewBox x y x1 y1 x2 y2 width height d points cx cy r rx ry".split(" ");
const media = "canvas,video,img,image,iframe,object,embed,input[type=image]";

function freeze(source: Element, style: CSSStyleDeclaration) {
  const values = [];
  for (const key of layout) {
    const value = style.getPropertyValue(key);
    if (value && !value.includes("url(")) values.push(`${key}:${value}`);
  }
  if (icons.has(style.maskImage)) values.push(`mask:${style.maskImage} center / contain no-repeat`);
  // The fragment has no interactive scrolling. Avoid a rounding error at fractional zoom
  // introducing scrollbars that take space away from the captured controls.
  values.push("scrollbar-width:none");
  if (
    source.childNodes.length === 1 &&
    source.firstChild?.nodeType === Node.TEXT_NODE &&
    source.clientHeight <= parseFloat(style.lineHeight) + 1 &&
    style.whiteSpace === "normal"
  )
    values.push("white-space:nowrap");
  return values.join(";");
}

function overlaySource(canvas: HTMLCanvasElement) {
  const image = viewerOverlays(canvas);
  if (!image) return;
  const output = document.createElement("canvas");
  output.width = image.width;
  output.height = image.height;
  const context = output.getContext("2d");
  if (!context) throw new Error("Cannot draw the overlays.");
  context.putImageData(image, 0, 0);
  return output.toDataURL();
}

function controls(node: Element, clone: Element) {
  if (node instanceof HTMLInputElement) {
    clone.setAttribute("type", node.type);
    if (!node.matches("[type=password],[type=file]")) clone.setAttribute("value", node.value);
    clone.toggleAttribute("checked", node.checked);
    clone.setAttribute("placeholder", node.placeholder);
    clone.setAttribute("min", node.min);
    clone.setAttribute("max", node.max);
  }
  if (node instanceof HTMLOptionElement) clone.toggleAttribute("selected", node.selected);
  if (node instanceof HTMLTextAreaElement) clone.textContent = node.value;
}

// Chromium paints an inert HTML fragment inside an SVG image. Build the fragment synchronously so
// marks, controls, scroll positions and the pointer all describe one instant, even during playback.
function fragment() {
  const doc = document.implementation.createHTMLDocument();
  const root = doc.createElement("div");
  // Lay out text at the same zoom as the window. Scaling after layout can truncate labels
  // because Chromium rounds glyph widths and borders in device pixels.
  root.style.zoom = String(devicePixelRatio);
  const dialogs = doc.createElement("div");
  const popovers = doc.createElement("div");
  function append(source: Node, parent: Element) {
    if (source.nodeType === Node.TEXT_NODE) {
      parent.append(source.textContent ?? "");
      return;
    }
    if (!(source instanceof Element) || source.matches("script,style,link,template,source")) return;
    const style = getComputedStyle(source);
    if (style.display === "none") return;
    const raster = source.matches(media);
    const overlay = source instanceof HTMLCanvasElement && overlaySource(source);
    const vector = source.matches(vectors);
    const tag = source.localName;
    const copy = vector
      ? doc.createElementNS("http://www.w3.org/2000/svg", tag)
      : doc.createElement(
          overlay ? "img" : raster || tag.includes("-") || tag === "body" ? "div" : tag,
        );
    copy.setAttribute("style", freeze(source, style));
    if (vector)
      for (const key of geometry) {
        const value = source.getAttribute(key);
        if (value) copy.setAttribute(key, value);
      }
    if (raster) {
      copy.style.backgroundColor = "black";
      if (overlay) copy.setAttribute("src", overlay);
    } else {
      controls(source, copy);
      const children =
        source instanceof HTMLSlotElement
          ? source.assignedNodes({ flatten: true })
          : (source.shadowRoot ?? source).childNodes;
      if (!(source instanceof HTMLTextAreaElement))
        for (const child of children) append(child, copy);
    }
    const modal = source.matches(":modal");
    if (modal || source.matches(":popover-open")) {
      const rect = source.getBoundingClientRect();
      Object.assign(copy.style, {
        position: "fixed",
        margin: "0",
        inset: "auto",
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        zIndex: modal ? "100000" : "100001",
      });
      if (modal) {
        const scrim = doc.createElement("div");
        scrim.style.cssText = `position:fixed;inset:0;z-index:100000;background-color:${getComputedStyle(source, "::backdrop").backgroundColor}`;
        dialogs.append(scrim, copy);
      } else popovers.append(copy);
      return;
    }
    const scroller = source.parentElement;
    if (scroller && (scroller.scrollTop || scroller.scrollLeft) && style.position !== "fixed")
      copy.style.translate = `${-scroller.scrollLeft}px ${-scroller.scrollTop}px`;
    parent.append(copy);
  }
  append(document.body, root);
  root.append(dialogs, popovers);
  return new XMLSerializer().serializeToString(root);
}

/** Build a private screenshot without reading any part of the live window's bitmap. */
export async function captureWithoutVideo(signal: AbortSignal) {
  try {
    const width = Math.round((visualViewport?.width ?? innerWidth) * devicePixelRatio);
    const height = Math.round((visualViewport?.height ?? innerHeight) * devicePixelRatio);
    const scale = Math.min(1, 1600 / Math.max(width, height));
    const output = document.createElement("canvas");
    output.width = Math.round(width * scale);
    output.height = Math.round(height * scale);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${fragment()}</foreignObject></svg>`;
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();
    signal.throwIfAborted();
    const context = output.getContext("2d", { alpha: false });
    if (!context) throw new Error("Cannot draw this window.");
    context.drawImage(image, 0, 0, output.width, output.height);
    const data = output.toDataURL().split(",")[1];
    if (!data) throw new Error("Empty capture.");
    return { image: data };
  } catch {
    return { error: "Cannot capture the window with video hidden." };
  }
}
