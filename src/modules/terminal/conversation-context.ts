import { contextPercent } from "../agent-context/format";

export interface ContextUsage {
  used: number | null;
  limit: number | null;
  estimated: boolean;
}

const number = new Intl.NumberFormat("en-US");

export class ConversationContext {
  readonly el = document.createElement("span");
  private readonly detail = document.createElement("span");
  private lastUsage?: ContextUsage | null;
  private lastPercent?: number;

  constructor() {
    this.el.className = "conversation-context";
    this.el.tabIndex = 0;
    const ring = document.createElement("span");
    ring.className = "conversation-context-ring";
    ring.setAttribute("aria-hidden", "true");
    this.detail.className = "conversation-context-tip";
    this.detail.setAttribute("aria-hidden", "true");
    this.el.append(ring, this.detail);
    this.el.onkeydown = (event) => {
      if (event.key === "Escape") this.el.classList.add("tip-dismissed");
    };
    this.el.onpointerenter = this.el.onfocus = () => this.el.classList.remove("tip-dismissed");
    this.update(null);
  }

  update(usage: ContextUsage | null, nativePercent?: number): void {
    if (usage === this.lastUsage && nativePercent === this.lastPercent) return;
    this.lastUsage = usage;
    this.lastPercent = nativePercent;
    const used = usage?.used;
    const limit = usage?.limit;
    const measured = used != null && limit != null && limit > 0;
    const percent = measured ? contextPercent(used, limit) : nativePercent;
    const estimated = measured && usage?.estimated;
    const fill = measured ? Math.min(100, (used / limit) * 100) : percent;
    this.el.style.setProperty("--context-fill", (fill ?? 0) + "%");
    this.el.classList.toggle("is-unmeasured", percent === undefined);
    this.el.classList.toggle("is-high", percent !== undefined && percent >= 85);
    const detail = measured
      ? `${number.format(used)} of ${estimated ? "about " : ""}${number.format(limit)} tokens used.`
      : used != null
        ? `${number.format(used)} tokens used. Window size unavailable.`
        : percent !== undefined
          ? `${percent}% of the context window used.`
          : "Waiting for the agent to report context usage.";
    this.el.setAttribute("role", percent !== undefined ? "meter" : "group");
    this.el.setAttribute(
      "aria-label",
      percent !== undefined ? "Context used" : "Context. " + detail,
    );
    if (percent !== undefined) {
      let value = (estimated ? "≈" : "") + percent;
      if (fill && percent === 0) value = "<1";
      if (fill !== undefined && fill < 100 && percent === 100) value = ">99";
      this.detail.textContent = used != null ? `${value}% context used. ${detail}` : detail;
      this.el.setAttribute("aria-valuemin", "0");
      this.el.setAttribute("aria-valuemax", "100");
      this.el.setAttribute("aria-valuenow", String(fill));
      this.el.setAttribute("aria-valuetext", this.detail.textContent);
    } else {
      this.detail.textContent = detail;
      for (const attr of ["aria-valuemin", "aria-valuemax", "aria-valuenow", "aria-valuetext"])
        this.el.removeAttribute(attr);
    }
  }
}
