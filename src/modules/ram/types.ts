// Shapes of the Rust `memory_report` command.

export type ProcessKind =
  | "app"
  | "web-view"
  | "agent"
  | "mcp"
  | "launcher"
  | "agent-tool"
  | "shell"
  | "command";

export interface ProcessEntry {
  pid: number;
  kind: ProcessKind;
  name: string;
  /** The MCP server, or the command at the top of the chain, it belongs to. */
  group: string | null;
  bytes: number;
  uptimeSecs: number;
}

export interface TerminalMemory {
  ptyId: string;
  /** Program name of the AI CLI polakapi started in the pane; null for a shell. */
  cli: string | null;
  cwd: string | null;
  processes: ProcessEntry[];
}

export interface SystemMemory {
  totalBytes: number;
  availableBytes: number;
  swapUsedBytes: number;
  swapTotalBytes: number;
}

export interface MemoryReport {
  /** "footprint" is what the system's own monitor shows; "resident" counts shared pages once per process. */
  measure: "footprint" | "resident";
  system: SystemMemory;
  app: ProcessEntry[];
  terminals: TerminalMemory[];
}
