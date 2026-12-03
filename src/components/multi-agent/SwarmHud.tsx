import { useEffect, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  Code2,
  Loader2,
  Pause,
  Play,
  Search,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  X,
  Crown,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SwarmRole, SwarmTask } from "@/lib/multi-agent";
import { SWARM_MAX_ROUNDS } from "@/lib/multi-agent";

export type SwarmActor = SwarmRole | "supervisor";

export interface SwarmCommandLog {
  command: string;
  exitCode: number;
  output: string;
}

export interface SwarmView {
  active: SwarmActor;
  status: string;
  round: number;
  tasks: SwarmTask[];
  startedAt: number;
  daytona: "idle" | "starting" | "ready" | "error";
  logs: SwarmCommandLog[];
  paused: boolean;
  awaitingApproval: boolean;
  fixes: number;
}

export const AGENT_META: Record<
  SwarmActor,
  { label: string; icon: typeof Brain; tone: string }
> = {
  supervisor: { label: "Supervisor", icon: Crown, tone: "text-foreground" },
  architect: { label: "Architect", icon: Brain, tone: "text-primary" },
  coder: { label: "Coder", icon: Code2, tone: "text-primary" },
  devops: { label: "DevOps", icon: Terminal, tone: "text-primary" },
  reviewer: { label: "Reviewer", icon: Search, tone: "text-primary" },
};

const CHAIN: SwarmRole[] = ["architect", "coder", "devops", "reviewer"];

function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

interface SwarmHudProps {
  view: SwarmView;
  autopilot: boolean;
  onAutopilot: (value: boolean) => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onApprove: () => void;
  onIntervene: (note: string) => void;
}

export function SwarmHud({
  view,
  autopilot,
  onAutopilot,
  onPause,
  onResume,
  onStop,
  onApprove,
  onIntervene,
}: SwarmHudProps) {
  const [now, setNow] = useState(() => view.startedAt);
  const [open, setOpen] = useState(true);
  const [showLogs, setShowLogs] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const done = view.tasks.filter((task) => task.status === "completed").length;
  const total = view.tasks.length;
  const visited = new Set<SwarmRole>();
  for (const task of view.tasks) if (task.status !== "pending") visited.add(task.role);
  if (total) visited.add("architect");
  if (view.fixes) visited.add("reviewer");
  const lastLog = view.logs.at(-1);

  return (
    <section
      aria-label="Multi-agent team"
      className="mb-2 overflow-hidden rounded-2xl border border-primary/30 bg-card/80 text-xs shadow-elevated backdrop-blur-md"
    >
      <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          {CHAIN.map((role, index) => {
            const meta = AGENT_META[role];
            const Icon = meta.icon;
            const isActive = view.active === role;
            const isDone = !isActive && visited.has(role);
            return (
              <div key={role} className="flex shrink-0 items-center gap-1.5">
                {index > 0 && <span className="h-px w-3 bg-border" />}
                <span
                  className={`flex items-center gap-1 rounded-lg border px-2 py-1 font-medium transition-all ${
                    isActive
                      ? "border-primary/60 bg-primary/15 text-foreground ring-2 ring-primary/30"
                      : isDone
                        ? "border-border bg-muted/40 text-foreground"
                        : "border-transparent text-muted-foreground opacity-60"
                  }`}
                >
                  {isActive ? (
                    <Loader2 className="size-3.5 animate-spin text-primary" />
                  ) : isDone ? (
                    <Check className="size-3.5 text-primary" />
                  ) : (
                    <Icon className="size-3.5" />
                  )}
                  {meta.label}
                </span>
              </div>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted-foreground">
          <span title="Round">
            R {view.round}/{SWARM_MAX_ROUNDS}
          </span>
          <span className="h-3 w-px bg-border" />
          <span title="Tasks done">
            {done}/{total || "–"}
          </span>
          <span className="h-3 w-px bg-border" />
          <span title="Elapsed">{elapsed(now - view.startedAt)}</span>
          <span className="h-3 w-px bg-border" />
          <span
            title="Daytona sandbox"
            className={`inline-flex items-center gap-1 ${view.daytona === "error" ? "text-destructive" : ""}`}
          >
            <span
              className={`size-1.5 rounded-full ${
                view.daytona === "ready"
                  ? "bg-primary"
                  : view.daytona === "starting"
                    ? "animate-pulse bg-primary/60"
                    : view.daytona === "error"
                      ? "bg-destructive"
                      : "bg-muted-foreground/40"
              }`}
            />
            Daytona
          </span>
          <button
            type="button"
            aria-label={open ? "Collapse team panel" : "Expand team panel"}
            onClick={() => setOpen((value) => !value)}
            className="rounded p-0.5 hover:bg-muted"
          >
            <ChevronDown className={`size-3.5 transition-transform ${open ? "" : "-rotate-90"}`} />
          </button>
        </div>
      </header>

      <div className="flex items-center gap-2 px-3 py-1.5" role="status">
        <span className={`size-2 rounded-full bg-primary ${view.paused ? "" : "animate-pulse"}`} />
        <span className="min-w-0 flex-1 truncate">
          <strong className="font-semibold">{AGENT_META[view.active].label}</strong>
          {view.paused ? " · paused" : view.status ? ` · ${view.status}` : ""}
        </span>
      </div>

      {open && (
        <div className="space-y-2 border-t border-border/60 px-3 py-2">
          {total > 0 && (
            <ol className="space-y-1">
              {view.tasks.map((task) => (
                <li key={task.id} className="flex items-start gap-2">
                  <span className="mt-0.5 shrink-0">
                    {task.status === "completed" ? (
                      <Check className="size-3.5 text-primary" />
                    ) : task.status === "in_progress" ? (
                      <Loader2 className="size-3.5 animate-spin text-primary" />
                    ) : task.status === "failed" ? (
                      <X className="size-3.5 text-destructive" />
                    ) : (
                      <span className="block size-3.5 rounded-full border border-border" />
                    )}
                  </span>
                  <span
                    dir="auto"
                    className={`min-w-0 flex-1 ${task.status === "completed" ? "text-muted-foreground line-through" : ""}`}
                  >
                    {task.title}
                  </span>
                  <span className="shrink-0 rounded bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">
                    {AGENT_META[task.role].label}
                    {task.attempts > 0 ? ` · fix ${task.attempts}` : ""}
                  </span>
                </li>
              ))}
            </ol>
          )}

          {lastLog && (
            <div className="overflow-hidden rounded-lg border border-border bg-background font-mono text-[11px]">
              <button
                type="button"
                onClick={() => setShowLogs((value) => !value)}
                className="flex w-full items-center gap-2 px-2 py-1 text-left hover:bg-muted/50"
              >
                <Terminal className="size-3 shrink-0 text-primary" />
                <span className="min-w-0 flex-1 truncate">$ {lastLog.command}</span>
                <span className={lastLog.exitCode === 0 ? "text-primary" : "text-destructive"}>
                  exit {lastLog.exitCode}
                </span>
              </button>
              {showLogs && (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap border-t border-border px-2 py-1.5 text-muted-foreground">
                  {view.logs
                    .map((log) => `$ ${log.command}\n${log.output.trim().slice(-3000)}\n[exit ${log.exitCode}]`)
                    .join("\n\n")}
                </pre>
              )}
            </div>
          )}

          {view.awaitingApproval && (
            <div className="flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/10 px-2 py-1.5">
              <ShieldCheck className="size-4 shrink-0 text-primary" />
              <span className="flex-1">Review the architect's plan, then start the team.</span>
              <Button size="sm" className="h-7" onClick={onApprove}>
                Approve plan
              </Button>
            </div>
          )}

          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!note.trim()) return;
              onIntervene(note.trim());
              setNote("");
            }}
          >
            <input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Intervene: guide the next agent…"
              aria-label="Guidance for the next agent"
              className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-primary/40"
            />
            <Button type="submit" size="sm" variant="ghost" className="h-7 px-2" aria-label="Send guidance">
              <Send className="size-3.5" />
            </Button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5">
            <label className="mr-auto inline-flex items-center gap-1.5 text-muted-foreground">
              <input
                type="checkbox"
                checked={autopilot}
                onChange={(event) => onAutopilot(event.target.checked)}
                className="accent-primary"
              />
              Auto-pilot
            </label>
            {view.paused ? (
              <Button size="sm" variant="outline" className="h-7" onClick={onResume}>
                <Play className="size-3.5" /> Resume
              </Button>
            ) : (
              <Button size="sm" variant="outline" className="h-7" onClick={onPause}>
                <Pause className="size-3.5" /> Pause
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-7 text-destructive" onClick={onStop}>
              <Square className="size-3.5" /> Stop
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
