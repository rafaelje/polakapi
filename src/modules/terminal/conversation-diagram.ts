const SVG_NS = "http://www.w3.org/2000/svg";
const PAGE_RULE = /(?:^|})\s*(?:html|body)(?:\s*,\s*(?:html|body))*\s*\{([^}]*)\}/g;

function box(svg: Element): [number, number, number, number] | null {
  const view = svg
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (view?.length === 4 && view.every(Number.isFinite))
    return view as [number, number, number, number];
  const width = parseFloat(svg.getAttribute("width") ?? "");
  const height = parseFloat(svg.getAttribute("height") ?? "");
  return width > 0 && height > 0 ? [0, 0, width, height] : null;
}

function pageBackground(css: string): string {
  let background = "";
  for (const rule of css.matchAll(PAGE_RULE)) {
    const value = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/.exec(rule[1])?.[1].trim();
    if (value) background = value;
  }
  if (!background || /gradient|url\(/i.test(background)) return "#ffffff";
  return background.replace(/\s*!important$/, "");
}

export function diagramSvg(html: string): string | null {
  const page = new DOMParser().parseFromString(html, "text/html");
  const svg = [...page.querySelectorAll("svg")].find((candidate) => {
    const size = box(candidate);
    return !!size && size[2] >= 200 && size[3] >= 120;
  });
  if (!svg) return null;
  const [x, y, width, height] = box(svg)!;
  for (const active of svg.querySelectorAll("script, foreignObject")) active.remove();
  const css = [...page.querySelectorAll("style")]
    .map((style) => style.textContent ?? "")
    .join("\n")
    .replace(/@import[^;]*;/g, "");
  const style = page.createElementNS(SVG_NS, "style");
  style.textContent =
    css +
    `\n:root { width: ${width}px !important; height: ${height}px !important; max-width: none !important; max-height: none !important; }`;
  const paper = page.createElementNS(SVG_NS, "rect");
  paper.setAttribute("x", String(x));
  paper.setAttribute("y", String(y));
  paper.setAttribute("width", String(width));
  paper.setAttribute("height", String(height));
  paper.setAttribute("style", "fill: " + pageBackground(css));
  svg.prepend(style, paper);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  return new XMLSerializer().serializeToString(svg);
}
