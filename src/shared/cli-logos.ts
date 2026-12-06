// Brand marks for the agent CLIs, from @lobehub/icons-static-svg 1.106.0 (MIT):
// claudecode-color, codex, cursor, geminicli-color and opencode. The marks are
// trademarks of their owners and only identify which CLI a pane or row uses.
// Monochrome marks use currentColor so they follow the surrounding text.
// `shell` is a generic terminal glyph for the local terminal, not a brand.

export type CliLogoId = "shell" | "claude" | "codex" | "cursor" | "gemini" | "opencode";

const SVG_NS = "http://www.w3.org/2000/svg";

const LOGOS: Record<CliLogoId, string> = {
  shell:
    '<svg fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24"><rect x="2.5" y="4" width="19" height="16" rx="3"></rect><path d="M7 9.5l3 2.5-3 2.5M12.5 15h4.5"></path></svg>',
  claude:
    '<svg viewBox="0 0 24 24"><path clip-rule="evenodd" d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z" fill="#D97757" fill-rule="evenodd"></path></svg>',
  codex:
    '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24"><path clip-rule="evenodd" d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"></path></svg>',
  cursor:
    '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24"><path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"></path></svg>',
  gemini:
    '<svg viewBox="0 0 24 24"><path d="M0 4.391A4.391 4.391 0 014.391 0h15.217A4.391 4.391 0 0124 4.391v15.217A4.391 4.391 0 0119.608 24H4.391A4.391 4.391 0 010 19.608V4.391z" fill="url(#lobe-icons-gemini-cli-_R_0_)"></path><path clip-rule="evenodd" d="M19.74 1.444a2.816 2.816 0 012.816 2.816v15.48a2.816 2.816 0 01-2.816 2.816H4.26a2.816 2.816 0 01-2.816-2.816V4.26A2.816 2.816 0 014.26 1.444h15.48zM7.236 8.564l7.752 3.728-7.752 3.727v2.802l9.557-4.596v-3.866L7.236 5.763v2.801z" fill="#1E1E2E" fill-rule="evenodd"></path><defs><linearGradient gradientUnits="userSpaceOnUse" id="lobe-icons-gemini-cli-_R_0_" x1="24" x2="0" y1="6.587" y2="16.494"><stop stop-color="#EE4D5D"></stop><stop offset=".328" stop-color="#B381DD"></stop><stop offset=".476" stop-color="#207CFE"></stop></linearGradient></defs></svg>',
  opencode:
    '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24"><path d="M16 6H8v12h8V6zm4 16H4V2h16v20z"></path></svg>',
};

let instance = 0;

/** True when `cliId` has a brand mark. */
export function hasCliLogo(cliId: string): cliId is CliLogoId {
  return Object.prototype.hasOwnProperty.call(LOGOS, cliId);
}

/**
 * A fresh decorative <svg> for the CLI, or null for ids without a mark. Gradient ids are made unique per instance so repeated marks
 * on one page never resolve to another copy's definitions.
 */
export function cliLogo(cliId: string, size = 14): SVGSVGElement | null {
  if (!hasCliLogo(cliId)) return null;
  const suffix = `-${++instance}`;
  const markup = LOGOS[cliId]
    .replace(/id="([^"]+)"/g, (_, id: string) => `id="${id}${suffix}"`)
    .replace(/url\(#([^)]+)\)/g, (_, id: string) => `url(#${id}${suffix})`);
  const doc = new DOMParser().parseFromString(
    markup.replace("<svg", `<svg xmlns="${SVG_NS}"`),
    "image/svg+xml",
  );
  const svg = document.importNode(doc.documentElement, true) as unknown as SVGSVGElement;
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("cli-logo", `cli-logo--${cliId}`);
  return svg;
}

/**
 * Replaces `el`'s content with the CLI's mark followed by `label`. Ids
 * without a mark get the label alone.
 */
export function setCliLabel(
  el: HTMLElement,
  cliId: string,
  label: string,
  description?: string,
): void {
  const text = document.createElement("span");
  text.className = "cli-label-text";
  text.textContent = label;
  if (description) {
    const detail = document.createElement("small");
    detail.className = "cli-label-detail";
    detail.textContent = description;
    text.append(detail);
  }
  const logo = cliLogo(cliId);
  el.replaceChildren(...(logo ? [logo, text] : [text]));
  el.classList.add("cli-labeled");
}
