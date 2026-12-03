import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  BookOpen,
  Download,
  Loader2,
  ChevronsLeft,
  Code2,
  LayoutDashboard,
  Palette,
  Rocket,
  Boxes,
  Moon,
  PanelRightOpen,
  Pencil,
  Plus,
  Search,
  SendHorizontal,
  KeyRound,
  Shield,
  Sparkles,
  Square,
  Sun,
  Trash2,
  User as UserIcon,
  Users,
} from "lucide-react";
import { confirmDialog, promptDialog } from "@/components/AppDialogs";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { inferLanguage, parseArtifactsFromText } from "@/lib/artifact-parser";
import {
  extractSecretRequests,
  planningQuestionsSchema,
  streamedFiles,
  type PlanningQuestion,
  type SecretRequest,
} from "@/lib/workspace-protocol";
import { conversationMarkdown, downloadFile } from "@/lib/workspace-tools";
import { manageProjectSecrets, sandboxAction } from "@/lib/workspace.functions";
import { cloudAdmin, type CloudAction } from "@/lib/cloud.functions";
import { extractCloudSchema, type CloudStatus } from "@/lib/cloud-core";
import type {
  ChatMessage,
  ChatSession,
  ExecutionMode,
  ProviderId,
  WorkspaceFile,
} from "@/lib/types";
import { inferAppPlatform, PLATFORM_IDEAS, type AppPlatform } from "@/lib/app-platforms";
import { BrandLogo } from "@/components/BrandLogo";
import { ModelSelector } from "@/components/ModelSelector";
import { ModeSelector } from "@/components/ModeSelector";
import { SwarmHud, type SwarmView, type SwarmCommandLog } from "@/components/multi-agent/SwarmHud";
import {
  SWARM_MAX_FIX_ATTEMPTS,
  SWARM_MAX_ROUNDS,
  coderTaskPrompt,
  devopsTaskPrompt,
  fallbackSwarmPlan,
  fixTaskPrompt,
  parseSwarmPlan,
  reviewerPrompt,
  type SwarmRole,
  type SwarmTask,
} from "@/lib/multi-agent";
import { PlatformSelector } from "@/components/PlatformSelector";
import { ProfileModal } from "@/components/ProfileModal";
import { SkillsModal } from "@/components/SkillsModal";
import { VoiceInput } from "@/components/VoiceInput";
import { WorkbenchPanel, type WorkbenchTab } from "@/components/WorkbenchPanel";
import { wantsNativeBuild } from "@/lib/native-builds";
import { TERMINAL_EVENT } from "@/lib/terminal-queue";
import { PlanningModal, type PlanningAnswer } from "@/components/PlanningModal";
import { ProjectSecretsModal } from "@/components/ProjectSecretsModal";
import { ChatMessageItem } from "@/components/chat/ChatMessageItem";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AGENT_MAX_STEPS,
  agentContinuePrompt,
  agentStatus,
  extractAgentCommands,
  formatCommandResultsPrompt,
  writesFiles,
  type AgentCommandResult,
} from "@/lib/agent";

type FileMap = Record<string, WorkspaceFile>;

interface ChatWorkspaceProps {
  chatId?: string;
  initialPrompt?: string;
  initialProvider?: ProviderId;
  initialModel?: string;
  initialMode?: ExecutionMode;
  initialPlatform?: AppPlatform;
}

interface PlanningState {
  loading: boolean;
  questions: PlanningQuestion[];
  history: ChatMessage[];
  chatId: string;
  text: string;
}

const DEFAULT_PROJECT_NAME = "Untitled project";

const CHAT_TILES = [
  { Icon: Code2, tone: "bg-chart-1/20 text-chart-1" },
  { Icon: Palette, tone: "bg-chart-2/20 text-chart-2" },
  { Icon: LayoutDashboard, tone: "bg-chart-3/20 text-chart-3" },
  { Icon: Rocket, tone: "bg-chart-4/20 text-chart-4" },
  { Icon: Boxes, tone: "bg-chart-5/20 text-chart-5" },
] as const;

/** Stable icon tile per conversation so the list is easy to scan. */
function chatTile(id: string) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return CHAT_TILES[hash % CHAT_TILES.length] ?? CHAT_TILES[0];
}

const DAY_MS = 86_400_000;
const HISTORY_GROUPS = ["Today", "Previous 7 days", "Older"] as const;

function historyGroup(updatedAt: string, now: number): (typeof HISTORY_GROUPS)[number] {
  const age = now - new Date(updatedAt).getTime();
  if (age < DAY_MS) return "Today";
  return age < 7 * DAY_MS ? "Previous 7 days" : "Older";
}

const newId = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const snapshotOf = (name: string, files: FileMap) => JSON.stringify({ name, files });

/** Providers reject two messages in a row from the same role, so merge them. */
function toApiMessages(history: ChatMessage[]) {
  const merged: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const message of history) {
    if (!message.content.trim()) continue;
    const last = merged.at(-1);
    if (last && last.role === message.role)
      last.content = `${last.content}\n\n${message.content}`.slice(0, 60000);
    else merged.push({ role: message.role, content: message.content.slice(0, 60000) });
  }
  return merged;
}

function parseQuestions(text: string): PlanningQuestion[] | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = planningQuestionsSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data.questions : null;
  } catch {
    return null;
  }
}

export function ChatWorkspace({
  chatId,
  initialPrompt,
  initialProvider = "lovable",
  initialModel = "openai/gpt-6.1-terra",
  initialMode = "build",
  initialPlatform = "web",
}: ChatWorkspaceProps) {
  const navigate = useNavigate();
  const {
    session,
    user,
    profile,
    isAdmin,
    loading: authLoading,
    refreshProfile,
    signOut,
  } = useAuth();
  const listSecrets = useServerFn(manageProjectSecrets);
  const cloudFn = useServerFn(cloudAdmin);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(initialMode === "design");
  const [tab, setTab] = useState<WorkbenchTab>("preview");
  const [theme, setTheme] = useState<"light" | "dark">("dark");
  useEffect(() => {
    const open = () => {
      setWorkbenchOpen(true);
      setTab("terminal");
    };
    window.addEventListener(TERMINAL_EVENT, open);
    return () => window.removeEventListener(TERMINAL_EVENT, open);
  }, []);

  const [history, setHistory] = useState<ChatSession[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [activeChatId, setActiveChatId] = useState(chatId && chatId !== "new" ? chatId : "");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [provider, setProvider] = useState<ProviderId>(initialProvider);
  const [model, setModel] = useState(initialModel);
  const [mode, setMode] = useState<ExecutionMode>(initialMode);
  const [appPlatform, setAppPlatform] = useState<AppPlatform>(initialPlatform);
  const [streaming, setStreaming] = useState(false);
  const [agentStep, setAgentStep] = useState(0);
  const [agentStatusText, setAgentStatusText] = useState("");
  const [buildRequests, setBuildRequests] = useState(0);
  const [enhancing, setEnhancing] = useState(false);

  const [files, setFiles] = useState<FileMap>({});
  const [live, setLive] = useState<{ files: FileMap; path: string } | null>(null);
  const [projectId, setProjectId] = useState("");
  const [projectName, setProjectName] = useState(DEFAULT_PROJECT_NAME);
  const [savedSnapshot, setSavedSnapshot] = useState("");
  const [saving, setSaving] = useState(false);
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [cloud, setCloud] = useState<CloudStatus | null>(null);
  const [cloudVersion, setCloudVersion] = useState(0);

  const [planning, setPlanning] = useState<PlanningState | null>(null);
  const [secretsModal, setSecretsModal] = useState<{ open: boolean; requests: SecretRequest[] }>({
    open: false,
    requests: [],
  });

  const abortRef = useRef<AbortController | null>(null);
  const [swarmView, setSwarmView] = useState<SwarmView | null>(null);
  const [swarmAutopilot, setSwarmAutopilot] = useState(true);
  const swarmAutopilotRef = useRef(true);
  swarmAutopilotRef.current = swarmAutopilot;
  const isPausedRef = useRef(false);
  const swarmStopRef = useRef(false);
  const approveRef = useRef<(() => void) | null>(null);
  const userInterventionText = useRef("");
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const autoSentRef = useRef(false);
  const filesRef = useRef(files);
  filesRef.current = files;
  const nameRef = useRef(projectName);
  nameRef.current = projectName;
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const chatIdRef = useRef(activeChatId);
  chatIdRef.current = activeChatId;
  const secretNamesRef = useRef(secretNames);
  secretNamesRef.current = secretNames;
  const cloudRef = useRef(cloud);
  cloudRef.current = cloud;
  const historyRef = useRef(history);
  historyRef.current = history;

  const userId = user?.id;
  const persisted = savedSnapshot !== "";
  const dirty = useMemo(
    () => snapshotOf(projectName, files) !== savedSnapshot,
    [projectName, files, savedSnapshot],
  );
  const fileCount = Object.keys(files).length;
  const previewCloud = useMemo(
    () =>
      projectId && cloud?.enabled
        ? {
            projectId,
            apiKey: cloud.backend === "codzer" ? cloud.apiKey : "",
            supabase:
              cloud.backend === "supabase" && cloud.supabaseUrl
                ? { url: cloud.supabaseUrl, key: cloud.supabaseKey }
                : null,
            version: cloudVersion,
          }
        : null,
    [projectId, cloud, cloudVersion],
  );
  const busy = streaming || planning !== null;

  useEffect(() => {
    setTheme(document.documentElement.classList.contains("dark") ? "dark" : "light");
  }, []);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    localStorage.setItem("bolt_theme", next);
    document.documentElement.setAttribute("data-theme", next);
    document.documentElement.classList.toggle("dark", next === "dark");
  };

  const resetWorkspace = useCallback(() => {
    setMessages([]);
    setFiles({});
    setLive(null);
    setProjectId("");
    setProjectName(DEFAULT_PROJECT_NAME);
    setSavedSnapshot("");
    setSecretNames([]);
    setCloud(null);
    setActiveChatId("");
  }, []);

  const loadHistory = useCallback(async () => {
    if (!user) return;
    const { data, error } = await supabase
      .from("chats")
      .select("id, url_id, description, provider, model, messages, created_at, updated_at")
      .order("updated_at", { ascending: false })
      .limit(50);
    if (!error && data) {
      setHistory(
        data.map((row) => ({
          ...row,
          provider: (row.provider as ProviderId) || "lovable",
          messages: Array.isArray(row.messages) ? (row.messages as unknown as ChatMessage[]) : [],
        })),
      );
    }
  }, [user]);

  useEffect(() => {
    if (!authLoading && !user)
      void navigate({ to: "/auth", search: { mode: "signin" }, replace: true });
  }, [authLoading, user, navigate]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const refreshSecrets = useCallback(
    async (id: string) => {
      try {
        const result = await listSecrets({ data: { projectId: id, action: "list" } });
        setSecretNames(result.keys.map((key) => key.name));
      } catch {
        setSecretNames([]);
      }
    },
    [listSecrets],
  );

  const refreshCloud = useCallback(
    async (id: string) => {
      try {
        setCloud((await cloudFn({ data: { projectId: id, action: "status" } })).status);
      } catch {
        setCloud(null);
      }
    },
    [cloudFn],
  );

  // Open a saved conversation, preferring the saved project files (which keep manual edits) over chat artifacts.
  useEffect(() => {
    if (!userId || !chatId || chatId === "new") {
      resetWorkspace();
      return;
    }
    let cancelled = false;
    setActiveChatId(chatId);
    void (async () => {
      const { data } = await supabase.from("chats").select("*").eq("id", chatId).maybeSingle();
      if (cancelled || !data) return;
      const loaded = Array.isArray(data.messages)
        ? (data.messages as unknown as ChatMessage[])
        : [];
      setMessages(loaded);
      setProvider((data.provider as ProviderId) || "lovable");
      setModel(data.model || "openai/gpt-6.1-terra");

      const linkedId = `proj_${chatId}`;
      const { data: project } = await supabase
        .from("projects")
        .select("id,name")
        .eq("id", linkedId)
        .maybeSingle();
      if (cancelled) return;
      if (project) {
        const { data: rows } = await supabase
          .from("project_files")
          .select("relative_path,content")
          .eq("project_id", project.id);
        if (cancelled) return;
        const loadedFiles: FileMap = Object.fromEntries(
          (rows ?? []).map((row) => [
            row.relative_path,
            {
              path: row.relative_path,
              content: row.content,
              language: inferLanguage(row.relative_path),
            },
          ]),
        );
        setFiles(loadedFiles);
        if (Object.keys(loadedFiles).length) setAppPlatform(inferAppPlatform(loadedFiles));
        setProjectId(project.id);
        setProjectName(project.name);
        setSavedSnapshot(snapshotOf(project.name, loadedFiles));
        if (Object.keys(loadedFiles).length) setWorkbenchOpen(true);
        void refreshSecrets(project.id);
        void refreshCloud(project.id);
        return;
      }
      let extracted: FileMap = {};
      for (const message of loaded)
        if (message.role === "assistant")
          extracted = { ...extracted, ...streamedFiles(message.content) };
      setFiles(extracted);
      if (Object.keys(extracted).length) setAppPlatform(inferAppPlatform(extracted));
      setProjectId("");
      setSavedSnapshot("");
      setSecretNames([]);
      setCloud(null);
      if (Object.keys(extracted).length) setWorkbenchOpen(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [chatId, userId, resetWorkspace, refreshSecrets, refreshCloud]);

  const ensureChatId = useCallback(() => {
    if (chatIdRef.current) return chatIdRef.current;
    const id = newId("chat");
    chatIdRef.current = id;
    setActiveChatId(id);
    return id;
  }, []);

  /** Saves the workspace to the user's project, creating it on first save. Returns the project id. */
  const saveProject = useCallback(
    async (options?: { files?: FileMap; name?: string; silent?: boolean }): Promise<string> => {
      if (!user) throw new Error("Sign in to save a project");
      const current = options?.files ?? filesRef.current;
      const name = (options?.name ?? nameRef.current).trim() || DEFAULT_PROJECT_NAME;
      const id = projectIdRef.current || `proj_${ensureChatId()}`;
      setSaving(true);
      try {
        const entries = Object.values(current);
        const size = (text: string) => new TextEncoder().encode(text).byteLength;
        const now = new Date().toISOString();
        const { error: projectError } = await supabase.from("projects").upsert({
          id,
          owner_id: user.id,
          name,
          total_files: entries.length,
          total_bytes: entries.reduce((sum, file) => sum + size(file.content), 0),
          storage_backend: "database",
          updated_at: now,
        });
        if (projectError) throw projectError;
        projectIdRef.current = id;
        setProjectId(id);
        const { data: previous, error: readError } = await supabase
          .from("project_files")
          .select("id,relative_path")
          .eq("project_id", id);
        if (readError) throw readError;
        if (entries.length) {
          const { error: fileError } = await supabase.from("project_files").upsert(
            entries.map((file) => ({
              id: `${id}:${file.path}`,
              owner_id: user.id,
              project_id: id,
              relative_path: file.path,
              content: file.content,
              mime_type: "text/plain",
              size_bytes: size(file.content),
              storage_location: "database",
              updated_at: now,
            })),
          );
          if (fileError) throw fileError;
        }
        const obsolete = (previous ?? [])
          .filter((file) => !current[file.relative_path])
          .map((file) => file.id);
        if (obsolete.length) {
          const { error } = await supabase.from("project_files").delete().in("id", obsolete);
          if (error) throw error;
        }
        setSavedSnapshot(snapshotOf(options?.name ?? nameRef.current, current));
        if (!options?.silent) toast.success("Project saved");
        return id;
      } finally {
        setSaving(false);
      }
    },
    [user, ensureChatId],
  );

  /** Returns the project id, saving first when there are unsaved changes or no project yet. */
  const ensureProject = useCallback(async () => {
    const unsaved = snapshotOf(nameRef.current, filesRef.current) !== savedSnapshot;
    if (projectIdRef.current && !unsaved) return projectIdRef.current;
    return saveProject({ silent: true });
  }, [saveProject, savedSnapshot]);

  /** Runs a Cloud Codzer action for this project, saving the project first if it does not exist yet. */
  const runCloud = useCallback(
    async (action: CloudAction) => {
      const id = await ensureProject();
      const result = await cloudFn({ data: { ...action, projectId: id } });
      setCloud(result.status);
      // Restart the preview so the app sees new tables, rules or a changed connection.
      if (!["status", "rows", "users", "files"].includes(action.action))
        setCloudVersion((version) => version + 1);
      return result;
    },
    [ensureProject, cloudFn],
  );

  const persistChat = useCallback(
    async (id: string, nextMessages: ChatMessage[]) => {
      if (!user) return;
      const description =
        historyRef.current.find((chat) => chat.id === id)?.description ??
        (nextMessages[0]?.content ?? "New Chat").slice(0, 80);
      const { error } = await supabase.from("chats").upsert({
        id,
        user_id: user.id,
        url_id: id,
        description,
        provider,
        model,
        messages: nextMessages as unknown as never,
        updated_at: new Date().toISOString(),
      });
      if (error) throw new Error(`Conversation could not be saved: ${error.message}`);
      // Keep the address shareable without remounting the workspace mid-session.
      if (!window.location.pathname.endsWith(`/chat/${id}`))
        window.history.replaceState(window.history.state, "", `/chat/${id}`);
      void loadHistory();
    },
    [user, provider, model, loadHistory],
  );

  const callChat = useCallback(
    (body: Record<string, unknown>, signal: AbortSignal) =>
      fetch("/api/chat", {
        signal,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session?.access_token ?? ""}`,
        },
        body: JSON.stringify({
          provider,
          model,
          appPlatform,
          secretNames: secretNamesRef.current,
          cloud: {
            backend: cloudRef.current?.backend ?? "codzer",
            tables: cloudRef.current?.tables.map((table) => table.name) ?? [],
          },
          ...body,
        }),
      }),
    [session, provider, model, appPlatform],
  );

  const generate = useCallback(
    async (
      currentId: string,
      turnHistory: ChatMessage[],
      kind: ExecutionMode,
      swarmRole?: SwarmRole,
    ): Promise<{ text: string; aborted: boolean; history: ChatMessage[] }> => {
      const assistantId = newId("a");
      setMessages([...turnHistory, { id: assistantId, role: "assistant", content: "", kind }]);
      setStreaming(true);
      const controller = new AbortController();
      abortRef.current = controller;
      let accumulated = "";
      let frame = 0;
      let committed = 0;
      let opened = false;
      const lastHistory = (): ChatMessage[] =>
        accumulated
          ? [...turnHistory, { id: assistantId, role: "assistant", content: accumulated, kind }]
          : turnHistory;

      const flush = () => {
        frame = 0;
        const snapshot = accumulated;
        setMessages((previous) =>
          previous.map((message) =>
            message.id === assistantId ? { ...message, content: snapshot } : message,
          ),
        );
        if (!writesFiles(kind)) return;
        const partial = streamedFiles(snapshot);
        const paths = Object.keys(partial);
        if (!paths.length) return;
        const complete = streamedFiles(snapshot, true);
        let writing = "";
        for (const path of paths)
          if (!complete[path] || complete[path].content !== partial[path]?.content) writing = path;
        setLive({ files: partial, path: writing });
        if (!opened) {
          opened = true;
          setWorkbenchOpen(true);
          setTab("code");
        }
        const done = Object.keys(complete).length;
        if (done > committed) {
          committed = done;
          // Only finished files reach the preview, so half-written scripts never run.
          setFiles((previous) => ({ ...previous, ...complete }));
        }
      };

      const finish = async (aborted: boolean) => {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        const finalMessages: ChatMessage[] = accumulated
          ? [...turnHistory, { id: assistantId, role: "assistant", content: accumulated, kind }]
          : turnHistory;
        setMessages(finalMessages);
        setLive(null);
        const produced = writesFiles(kind) ? streamedFiles(accumulated, aborted) : {};
        let nextFiles = filesRef.current;
        let nextName = nameRef.current;
        if (Object.keys(produced).length) {
          nextFiles = { ...filesRef.current, ...produced };
          setFiles(nextFiles);
          const title = parseArtifactsFromText(accumulated).artifacts[0]?.title;
          if (title && nextName === DEFAULT_PROJECT_NAME) {
            nextName = title.slice(0, 80);
            setProjectName(nextName);
          }
          setWorkbenchOpen(true);
          if (Object.keys(nextFiles).some((path) => /\.html?$/i.test(path))) setTab("preview");
        }
        try {
          await persistChat(currentId, finalMessages);
          if (Object.keys(produced).length)
            await saveProject({ files: nextFiles, name: nextName, silent: true });
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "Save failed");
        }
        if (!aborted) {
          const requests = extractSecretRequests(accumulated).filter(
            (request) => !secretNamesRef.current.includes(request.name),
          );
          if (requests.length) setSecretsModal({ open: true, requests });
          if (wantsNativeBuild(accumulated)) {
            setWorkbenchOpen(true);
            setTab("build");
            setBuildRequests((count) => count + 1);
          }
          const tables = extractCloudSchema(accumulated);
          if (tables.length && cloudRef.current?.backend !== "supabase") {
            try {
              await runCloud({ action: "applySchema", tables });
              toast.success(
                `Cloud database ready: ${tables.map((table) => table.name).join(", ")}`,
              );
            } catch (error) {
              toast.error(
                error instanceof Error ? error.message : "Could not set up the Cloud database",
              );
            }
          }
        }
      };

      try {
        const response = await callChat(
          {
            messages: toApiMessages(turnHistory),
            files: Object.values(filesRef.current).map(({ path, content }) => ({
              path,
              content: content.slice(0, 200000),
            })),
            mode: kind,
            ...(swarmRole ? { swarmRole } : {}),
          },
          controller.signal,
        );
        if (!response.ok || !response.body) {
          const failure = (await response.json().catch(() => ({}))) as { error?: string };
          if (response.status === 429 && failure.error) {
            toast.error(failure.error, {
              action: { label: "See plans", onClick: () => void navigate({ to: "/pricing" }) },
            });
            controller.abort();
          }
          throw new Error(failure.error || `Request failed (${response.status})`);
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          accumulated += decoder.decode(value, { stream: true });
          if (!frame) frame = requestAnimationFrame(flush);
        }
        await finish(false);
        return { text: accumulated, aborted: false, history: lastHistory() };
      } catch (error) {
        if (!controller.signal.aborted)
          toast.error(error instanceof Error ? error.message : "Failed to send message");
        await finish(true);
        return { text: accumulated, aborted: true, history: lastHistory() };
      } finally {
        abortRef.current = null;
        setStreaming(false);
      }
    },
    [callChat, persistChat, saveProject, runCloud, navigate],
  );

  const discover = useCallback(
    async (currentId: string, turnHistory: ChatMessage[], text: string) => {
      setPlanning({ loading: true, questions: [], history: turnHistory, chatId: currentId, text });
      const controller = new AbortController();
      abortRef.current = controller;
      let questions: PlanningQuestion[] | null = null;
      try {
        const response = await callChat(
          { messages: toApiMessages(turnHistory), mode: "plan", phase: "questions" },
          controller.signal,
        );
        if (response.ok) questions = parseQuestions(await response.text());
      } catch {
        if (controller.signal.aborted) return;
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
      if (controller.signal.aborted) return;
      if (questions) {
        setPlanning({ loading: false, questions, history: turnHistory, chatId: currentId, text });
      } else {
        setPlanning(null);
        await generate(currentId, turnHistory, "plan");
      }
    },
    [callChat, generate],
  );

  /** Autonomous Daytona runner: works in any code mode (build, design, agent), executes commands in Daytona, fixes errors, and shuts down the sandbox when finished. */
  const runAgent = useCallback(
    async (currentId: string, turnHistory: ChatMessage[], activeMode: ExecutionMode = "agent") => {
      let history = turnHistory;
      let sandboxStarted = false;
      let sandboxCwd: string | undefined;

      const ensureDaytonaReady = async (): Promise<boolean> => {
        if (sandboxStarted) return true;
        setAgentStatusText("Starting Daytona sandbox…");
        let res = await sandboxAction({ data: { projectId: currentId, action: "connect" } });
        sandboxStarted = true;
        for (let attempt = 0; attempt < 25 && res.state !== "started"; attempt++) {
          if (abortRef.current?.signal.aborted) return false;
          await new Promise((resolve) => setTimeout(resolve, 2000));
          res = await sandboxAction({ data: { projectId: currentId, action: "status" } });
        }
        return res.state === "started";
      };

      try {
        for (let step = 1; step <= AGENT_MAX_STEPS; step++) {
          setAgentStep(step);
          setAgentStatusText("");
          const result = await generate(currentId, history, activeMode);
          if (result.aborted || !result.text) break;

          const commands = extractAgentCommands(result.text);
          const wantsDone = activeMode === "agent" ? agentStatus(result.text) === "done" : true;

          if (commands.length > 0 && step < AGENT_MAX_STEPS) {
            const commandResults: AgentCommandResult[] = [];
            let hadErrors = false;
            try {
              const ready = await ensureDaytonaReady();
              if (!ready) {
                commandResults.push({
                  command: commands[0] ?? "",
                  exitCode: 1,
                  output: "Daytona sandbox did not reach started state in time.",
                });
                hadErrors = true;
              } else {
                setAgentStatusText("Syncing files to Daytona…");
                await sandboxAction({ data: { projectId: currentId, action: "sync" } });
                for (const command of commands) {
                  if (abortRef.current?.signal.aborted) break;
                  setAgentStatusText(`Running in Daytona: ${command.slice(0, 60)}`);
                  const execRes = await sandboxAction({
                    data: {
                      projectId: currentId,
                      action: "execute",
                      command,
                      ...(sandboxCwd ? { cwd: sandboxCwd } : {}),
                    },
                  });
                  sandboxCwd = execRes.cwd;
                  const exitCode = execRes.exitCode ?? 0;
                  if (exitCode !== 0) hadErrors = true;
                  commandResults.push({ command, exitCode, output: execRes.output });
                }
              }
            } catch (sandboxError) {
              hadErrors = true;
              commandResults.push({
                command: commands[0] ?? "daytona",
                exitCode: 1,
                output:
                  sandboxError instanceof Error
                    ? sandboxError.message
                    : "Failed to run command in Daytona sandbox.",
              });
            }

            if (abortRef.current?.signal.aborted) break;
            if (!hadErrors && wantsDone) break;

            history = [
              ...result.history,
              {
                id: newId("u"),
                role: "user",
                content: formatCommandResultsPrompt(step + 1, commandResults, hadErrors),
              },
            ];
            setMessages(history);
            continue;
          }

          if (wantsDone || step === AGENT_MAX_STEPS) break;
          history = [
            ...result.history,
            { id: newId("u"), role: "user", content: agentContinuePrompt(step + 1) },
          ];
          setMessages(history);
        }
      } finally {
        if (sandboxStarted) {
          setAgentStatusText("Stopping Daytona sandbox…");
          try {
            await sandboxAction({ data: { projectId: currentId, action: "stop" } });
          } catch {
            // Best-effort auto-shutdown
          }
        }
        setAgentStatusText("");
        setAgentStep(0);
      }
    },
    [generate],
  );

  /** Multi-agent loop: architect plans, coder writes, devops verifies in Daytona, reviewer diagnoses failures. */
  const runSwarm = useCallback(
    async (currentId: string, turnHistory: ChatMessage[]) => {
      let history = turnHistory;
      let round = 0;
      let sandboxStarted = false;
      let sandboxCwd: string | undefined;
      swarmStopRef.current = false;
      isPausedRef.current = false;
      userInterventionText.current = "";
      const patch = (update: Partial<SwarmView> | ((view: SwarmView) => Partial<SwarmView>)) =>
        setSwarmView((view) =>
          view ? { ...view, ...(typeof update === "function" ? update(view) : update) } : view,
        );
      setSwarmView({
        active: "supervisor",
        status: "Starting the team…",
        round: 0,
        tasks: [],
        startedAt: Date.now(),
        daytona: "idle",
        logs: [],
        paused: false,
        awaitingApproval: false,
        fixes: 0,
      });
      const stopped = () => swarmStopRef.current;
      const takeNote = () => {
        const note = userInterventionText.current;
        userInterventionText.current = "";
        return note;
      };
      const gate = async () => {
        while (isPausedRef.current && !stopped())
          await new Promise((resolve) => setTimeout(resolve, 300));
        if (!swarmAutopilotRef.current && !stopped()) {
          patch({ awaitingApproval: true, status: "Waiting for your approval" });
          await new Promise<void>((resolve) => {
            approveRef.current = resolve;
            const poll = setInterval(() => {
              if (stopped()) {
                clearInterval(poll);
                resolve();
              }
            }, 300);
          });
          approveRef.current = null;
          patch({ awaitingApproval: false });
        }
        return !stopped();
      };
      const turn = async (role: SwarmRole, prompt: string) => {
        round += 1;
        patch({ active: role, round, status: `${role} working…` });
        history = [...history, { id: newId("u"), role: "user", content: prompt }];
        const result = await generate(currentId, history, "swarm", role);
        history = result.history;
        if (result.aborted) swarmStopRef.current = true;
        return result.text;
      };
      const setTask = (id: string, update: Partial<SwarmTask>) =>
        patch((view) => ({
          tasks: view.tasks.map((task) => (task.id === id ? { ...task, ...update } : task)),
        }));
      const ensureDaytona = async () => {
        if (sandboxStarted) return true;
        patch({ daytona: "starting", status: "Starting Daytona sandbox…" });
        let res = await sandboxAction({ data: { projectId: currentId, action: "connect" } });
        sandboxStarted = true;
        for (let i = 0; i < 25 && res.state !== "started"; i++) {
          if (stopped()) return false;
          await new Promise((resolve) => setTimeout(resolve, 2000));
          res = await sandboxAction({ data: { projectId: currentId, action: "status" } });
        }
        const ok = res.state === "started";
        patch({ daytona: ok ? "ready" : "error" });
        return ok;
      };
      const runChecks = async (commands: string[]): Promise<SwarmCommandLog[]> => {
        const logs: SwarmCommandLog[] = [];
        try {
          if (!(await ensureDaytona()))
            return [
              {
                command: commands[0] ?? "daytona",
                exitCode: 1,
                output: "Daytona sandbox did not start in time.",
              },
            ];
          patch({ status: "Syncing files to Daytona…" });
          await sandboxAction({ data: { projectId: currentId, action: "sync" } });
          for (const command of commands) {
            if (stopped()) break;
            patch({ status: `Running: ${command.slice(0, 60)}` });
            const res = await sandboxAction({
              data: {
                projectId: currentId,
                action: "execute",
                command,
                ...(sandboxCwd ? { cwd: sandboxCwd } : {}),
              },
            });
            sandboxCwd = res.cwd;
            const log = { command, exitCode: res.exitCode ?? 0, output: res.output };
            logs.push(log);
            patch((view) => ({ logs: [...view.logs, log].slice(-30) }));
          }
        } catch (error) {
          const log = {
            command: commands[0] ?? "daytona",
            exitCode: 1,
            output: error instanceof Error ? error.message : "Daytona command failed.",
          };
          logs.push(log);
          patch((view) => ({ logs: [...view.logs, log].slice(-30) }));
        }
        return logs;
      };

      try {
        const planText = await turn(
          "architect",
          "Supervisor → Architect: write the blueprint and plan for the goal above.",
        );
        if (stopped()) return;
        const tasks =
          parseSwarmPlan(planText) ??
          fallbackSwarmPlan(turnHistory.at(-1)?.content ?? "Build the app");
        patch({ tasks });

        for (const task of tasks) {
          if (round >= SWARM_MAX_ROUNDS || !(await gate())) break;
          setTask(task.id, { status: "in_progress" });
          if (task.role === "coder") {
            await turn("coder", coderTaskPrompt(task, takeNote()));
            if (stopped()) break;
            setTask(task.id, { status: "completed" });
            continue;
          }
          let attempts = 0;
          let passed = false;
          while (!stopped() && round < SWARM_MAX_ROUNDS) {
            const devText = await turn("devops", devopsTaskPrompt(task, takeNote()));
            if (stopped()) break;
            const commands = extractAgentCommands(devText);
            if (!commands.length) {
              passed = true;
              break;
            }
            const logs = await runChecks(commands);
            const failed = logs.filter((log) => log.exitCode !== 0);
            if (!failed.length) {
              passed = true;
              break;
            }
            if (attempts >= SWARM_MAX_FIX_ATTEMPTS || round + 2 > SWARM_MAX_ROUNDS) break;
            attempts += 1;
            setTask(task.id, { attempts });
            patch((view) => ({ fixes: view.fixes + 1 }));
            if (!(await gate())) break;
            const report = failed
              .map((log) => `$ ${log.command}\nexit ${log.exitCode}\n${log.output.slice(-3000)}`)
              .join("\n\n");
            const review = await turn("reviewer", reviewerPrompt(report));
            if (stopped()) break;
            await turn(
              "coder",
              fixTaskPrompt(review) +
                (userInterventionText.current ? `\nUser guidance: ${takeNote()}` : ""),
            );
          }
          setTask(task.id, { status: passed ? "completed" : "failed" });
          if (!passed) break;
        }
        patch((view) => ({
          active: "supervisor",
          status: stopped()
            ? "Stopped"
            : view.tasks.every((task) => task.status === "completed")
              ? "All tasks completed"
              : round >= SWARM_MAX_ROUNDS
                ? "Round limit reached"
                : "Finished with failures",
        }));
      } finally {
        if (sandboxStarted) {
          try {
            await sandboxAction({ data: { projectId: currentId, action: "stop" } });
          } catch {
            // Best-effort shutdown
          }
          patch({ daytona: "idle" });
        }
        patch({ paused: false, awaitingApproval: false });
      }
    },
    [generate],
  );

  const sendMessage = useCallback(
    async (textOverride?: string, modeOverride?: ExecutionMode) => {
      const text = (textOverride ?? input).trim();
      if (!text || streaming || planning || !session?.access_token) return;
      const turnMode = modeOverride ?? mode;
      const currentId = ensureChatId();
      const turnHistory: ChatMessage[] = [
        ...messages,
        { id: newId("u"), role: "user", content: text },
      ];
      setMessages(turnHistory);
      setInput("");
      if (turnMode === "plan") await discover(currentId, turnHistory, text);
      else if (turnMode === "swarm") await runSwarm(currentId, turnHistory);
      else await runAgent(currentId, turnHistory, turnMode);
    },
    [
      input,
      streaming,
      planning,
      session,
      mode,
      messages,
      ensureChatId,
      discover,
      runAgent,
      runSwarm,
    ],
  );

  const submitAnswers = (answers: PlanningAnswer[]) => {
    if (!planning) return;
    const { history: turnHistory, chatId: currentId } = planning;
    setPlanning(null);
    const withAnswers: ChatMessage[] = answers.length
      ? [
          ...turnHistory,
          {
            id: newId("u"),
            role: "user",
            content: `My answers:\n${answers.map((item) => `• ${item.question}\n   → ${item.answer}`).join("\n")}`,
          },
        ]
      : turnHistory;
    setMessages(withAnswers);
    void generate(currentId, withAnswers, "plan");
  };

  const cancelPlanning = useCallback(() => {
    abortRef.current?.abort();
    setPlanning((current) => {
      if (current) {
        setMessages(current.history.slice(0, -1));
        setInput(current.text);
      }
      return null;
    });
  }, []);

  const buildPlan = useCallback(() => {
    setMode("build");
    void sendMessage("Build the project now, following the approved plan above.", "build");
  }, [sendMessage]);

  const openWorkbench = useCallback(() => setWorkbenchOpen(true), []);
  const openSecrets = useCallback(
    (requests: SecretRequest[]) => setSecretsModal({ open: true, requests }),
    [],
  );

  useEffect(() => {
    if (initialPrompt && session?.access_token && !autoSentRef.current) {
      autoSentRef.current = true;
      void sendMessage(initialPrompt);
    }
  }, [initialPrompt, session, sendMessage]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({
      behavior: streaming ? "auto" : "smooth",
      block: "end",
    });
  }, [messages, streaming]);

  const handleEnhance = async () => {
    if (!input.trim() || enhancing || !session?.access_token) return;
    setEnhancing(true);
    try {
      const response = await fetch("/api/enhancer", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ message: input.trim() }),
      });
      const data = (await response.json()) as { enhanced?: string; error?: string };
      if (!response.ok) throw new Error(data.error || "Enhance failed");
      if (data.enhanced) setInput(data.enhanced);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not enhance prompt");
    } finally {
      setEnhancing(false);
    }
  };

  const startNewChat = () => {
    resetWorkspace();
    chatIdRef.current = "";
    setWorkbenchOpen(false);
    setSidebarOpen(false);
    void navigate({ to: "/chat" });
  };

  const handleDeleteChat = async (id: string) => {
    if (
      busy ||
      !(await confirmDialog({
        title: "Delete this conversation?",
        description: "This cannot be undone.",
        confirmLabel: "Delete conversation",
        danger: true,
      }))
    )
      return;
    const { error } = await supabase.from("chats").delete().eq("id", id);
    if (error) {
      toast.error(error.message);
      return;
    }
    setHistory((previous) => previous.filter((chat) => chat.id !== id));
    if (activeChatId === id) startNewChat();
    toast.success("Chat deleted");
  };

  const renameChat = async (item: ChatSession) => {
    const description = await promptDialog({
      title: "Rename conversation",
      label: "Conversation name",
      defaultValue: item.description,
      confirmLabel: "Rename",
    });
    if (!description) return;
    const { error } = await supabase
      .from("chats")
      .update({ description: description.slice(0, 80) })
      .eq("id", item.id);
    if (error) toast.error(error.message);
    else
      setHistory((previous) =>
        previous.map((chat) =>
          chat.id === item.id ? { ...chat, description: description.slice(0, 80) } : chat,
        ),
      );
  };

  if (authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    );
  }

  const lastMessageId = messages.at(-1)?.id;
  const headerButton =
    "inline-flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

  const visibleHistory = history.filter((item) =>
    item.description.toLowerCase().includes(historySearch.toLowerCase()),
  );
  const now = Date.now();
  const activeChat = history.find((item) => item.id === activeChatId);
  const title =
    fileCount > 0 && projectName !== DEFAULT_PROJECT_NAME
      ? projectName
      : activeChat?.description || (messages.length ? projectName : "New chat");
  const ActiveTile = chatTile(activeChatId || "new");
  const toggleSidebar = () => {
    if (window.matchMedia("(min-width: 1024px)").matches) setSidebarCollapsed((value) => !value);
    else setSidebarOpen((value) => !value);
  };
  const sidebarLink =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent";

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-background text-foreground lg:gap-2 lg:p-2">
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-background/70 backdrop-blur-sm lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-72 shrink-0 flex-col bg-sidebar px-2 pb-2 max-lg:border-r max-lg:border-border lg:static lg:z-auto lg:w-64 lg:px-1 lg:pb-0 ${
          sidebarOpen ? "flex" : "hidden"
        } ${sidebarCollapsed ? "lg:hidden" : "lg:flex"}`}
      >
        <div className="flex h-14 shrink-0 items-center justify-between px-2">
          <Link to="/" aria-label="Whiterchat home">
            <BrandLogo />
          </Link>
          <button
            type="button"
            aria-label="Search conversations"
            aria-expanded={searchOpen || historySearch !== ""}
            title="Search conversations"
            onClick={() => setSearchOpen((open) => !open)}
            className={headerButton}
          >
            <Search className="size-4" />
          </button>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={startNewChat}
          className="mx-1 flex items-center gap-2.5 rounded-xl border border-border bg-card/60 px-3 py-2.5 text-[13px] font-medium transition-colors hover:border-primary/50 hover:bg-card disabled:pointer-events-none disabled:opacity-50"
        >
          <Plus className="size-4 text-muted-foreground" /> New chat
        </button>
        {(searchOpen || historySearch !== "") && (
          <label className="mx-1 mt-2 flex items-center gap-2 rounded-xl border border-border bg-card/60 px-3 py-2">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              autoFocus
              value={historySearch}
              onChange={(event) => setHistorySearch(event.target.value)}
              placeholder="Search conversations"
              className="min-w-0 flex-1 bg-transparent text-xs outline-hidden placeholder:text-muted-foreground"
            />
          </label>
        )}
        <nav
          aria-label="Conversations"
          className="thin-scroll mt-3 flex-1 overflow-y-auto px-1 pb-3"
        >
          {history.length === 0 ? (
            <p className="px-2 py-4 text-xs text-muted-foreground">No saved conversations yet.</p>
          ) : visibleHistory.length === 0 ? (
            <p className="px-2 py-4 text-xs text-muted-foreground">No conversations match.</p>
          ) : (
            HISTORY_GROUPS.map((group) => {
              const items = visibleHistory.filter(
                (item) => historyGroup(item.updated_at, now) === group,
              );
              if (!items.length) return null;
              return (
                <section key={group} className="mb-3">
                  <h2 className="px-2 pb-1.5 pt-1 text-[11px] font-medium text-muted-foreground">
                    {group}
                  </h2>
                  <ul className="space-y-0.5">
                    {items.map((item) => {
                      const tile = chatTile(item.id);
                      return (
                        <li
                          key={item.id}
                          className={`group flex items-center gap-2.5 rounded-xl pl-2 pr-1 text-[13px] transition-colors ${
                            activeChatId === item.id
                              ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                              : "text-sidebar-foreground hover:bg-sidebar-accent/60"
                          }`}
                        >
                          <span
                            className={`flex size-6 shrink-0 items-center justify-center rounded-md ${tile.tone}`}
                          >
                            <tile.Icon className="size-3.5" />
                          </span>
                          <Link
                            to="/chat/$id"
                            params={{ id: item.id }}
                            dir="auto"
                            className="min-w-0 flex-1 truncate py-2"
                            onClick={(event) => {
                              if (busy) event.preventDefault();
                              else setSidebarOpen(false);
                            }}
                          >
                            {item.description || "Untitled chat"}
                          </Link>
                          <button
                            type="button"
                            aria-label="Rename conversation"
                            title="Rename"
                            disabled={busy}
                            onClick={() => void renameChat(item)}
                            className="rounded p-1 text-muted-foreground transition-opacity hover:text-foreground focus-visible:opacity-100 lg:opacity-0 lg:group-hover:opacity-100"
                          >
                            <Pencil className="size-3" />
                          </button>
                          <button
                            type="button"
                            aria-label="Delete conversation"
                            title="Delete"
                            onClick={() => void handleDeleteChat(item.id)}
                            className="rounded p-1 text-muted-foreground transition-opacity hover:text-destructive focus-visible:opacity-100 lg:opacity-0 lg:group-hover:opacity-100"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })
          )}
        </nav>
        <div className="mx-1 shrink-0 space-y-0.5 rounded-xl border border-border bg-card/60 p-1.5">
          <Link to="/explore" search={{ q: "" }} className={sidebarLink}>
            <Users className="size-4 text-primary" /> Explore community
          </Link>
          {isAdmin && (
            <Link to="/admin/storage" className={sidebarLink}>
              <Shield className="size-4 text-primary" /> Admin storage
            </Link>
          )}
          <button type="button" onClick={() => setSkillsOpen(true)} className={sidebarLink}>
            <BookOpen className="size-4 text-primary" /> Skills
          </button>
          <button type="button" onClick={() => setProfileOpen(true)} className={sidebarLink}>
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-brand-accent-soft text-primary">
              <UserIcon className="size-3" />
            </span>
            <span className="truncate">{profile?.display_name || user?.email || "Account"}</span>
          </button>
        </div>
      </aside>

      <div className="builder-panel @container flex min-w-0 flex-1 flex-col overflow-hidden lg:rounded-2xl lg:border lg:border-border">
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="Toggle sidebar"
              className={headerButton}
            >
              <ChevronsLeft
                className={`size-4 transition-transform ${sidebarCollapsed ? "lg:rotate-180" : ""}`}
              />
            </button>
            <span
              className={`flex size-7 shrink-0 items-center justify-center rounded-lg ${ActiveTile.tone}`}
            >
              <ActiveTile.Icon className="size-4" />
            </span>
            <span dir="auto" className="min-w-0 truncate text-sm font-semibold">
              {title}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Link
              to="/explore"
              search={{ q: "" }}
              className={`${headerButton} @max-lg:hidden`}
              title="Explore community"
              aria-label="Explore community"
            >
              <Users className="size-4" />
            </Link>
            <button
              type="button"
              className={headerButton}
              title="Export conversation"
              aria-label="Export conversation"
              disabled={!messages.length || busy}
              onClick={() =>
                downloadFile(
                  "whiterchat-conversation.md",
                  conversationMarkdown(messages),
                  "text/markdown",
                )
              }
            >
              <Download className="size-4" />
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle theme"
              title="Toggle theme"
              className={headerButton}
            >
              {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </button>
            <Button
              variant={workbenchOpen ? "secondary" : "outline"}
              size="sm"
              className="ml-1"
              onClick={() => setWorkbenchOpen((open) => !open)}
            >
              <PanelRightOpen className="text-primary" />
              <span className="@max-lg:hidden">Workbench</span>
              {fileCount > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-semibold text-primary">
                  {fileCount}
                </span>
              )}
            </Button>
          </div>
        </header>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="thin-scroll flex-1 overflow-y-auto px-4 py-6">
            <div className="mx-auto max-w-3xl space-y-6">
              {messages.length === 0 ? (
                <div className="pt-[8vh] text-center">
                  <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground">
                    <span className="size-1.5 rounded-full bg-success" /> Live code · Preview ·
                    Cloud terminal
                  </span>
                  <h1 className="mt-5 text-4xl font-bold tracking-tight sm:text-5xl">
                    What do you want to <span className="text-gradient">build?</span>
                  </h1>
                  <p className="mx-auto mt-3 max-w-md text-sm text-muted-foreground">
                    Choose a platform and describe your app. Get downloadable source code, automated
                    checks and fixes in Daytona. Switch to Plan to answer a few questions first.
                  </p>
                  <div className="mx-auto mt-8 grid max-w-2xl gap-2 text-left sm:grid-cols-2">
                    {PLATFORM_IDEAS[appPlatform].map((suggestion) => (
                      <button
                        key={suggestion}
                        type="button"
                        onClick={() => setInput(suggestion)}
                        className="rounded-xl border border-border bg-card px-4 py-3 text-xs leading-relaxed text-muted-foreground transition-all hover:border-primary/50 hover:text-foreground hover:shadow-glow"
                      >
                        {suggestion}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((message) => (
                  <ChatMessageItem
                    key={message.id}
                    message={message}
                    active={
                      streaming && message.id === lastMessageId && message.role === "assistant"
                    }
                    busy={busy}
                    livePath={live?.path ?? ""}
                    savedSecrets={secretNames}
                    onOpenWorkbench={openWorkbench}
                    onBuildPlan={buildPlan}
                    onOpenSecrets={openSecrets}
                  />
                ))
              )}
              <div ref={messagesEndRef} />
            </div>
          </div>

          <div className="px-4 pb-4 pt-1">
            <div className="relative mx-auto max-w-3xl">
              {planning && (
                <PlanningModal
                  loading={planning.loading}
                  questions={planning.questions}
                  onCancel={cancelPlanning}
                  onSubmit={submitAnswers}
                />
              )}
              {swarmView && (mode === "swarm" || streaming) && (
                <div className="mb-2">
                  <SwarmHud
                    view={swarmView}
                    autopilot={swarmAutopilot}
                    onAutopilot={setSwarmAutopilot}
                    onPause={() => {
                      isPausedRef.current = true;
                      setSwarmView((view) => (view ? { ...view, paused: true } : view));
                    }}
                    onResume={() => {
                      isPausedRef.current = false;
                      setSwarmView((view) => (view ? { ...view, paused: false } : view));
                    }}
                    onStop={() => {
                      swarmStopRef.current = true;
                      isPausedRef.current = false;
                      abortRef.current?.abort();
                      approveRef.current?.();
                    }}
                    onApprove={() => approveRef.current?.()}
                    onIntervene={(note) => {
                      userInterventionText.current = note;
                      toast.success("Note will be sent to the next agent");
                    }}
                  />
                </div>
              )}
              {agentStep > 0 && (
                <div
                  role="status"
                  className="mb-2 flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-foreground"
                >
                  <span className="size-2 animate-pulse rounded-full bg-primary" />
                  <span className="flex-1">
                    Agent working — step {agentStep} of {AGENT_MAX_STEPS}
                    {agentStatusText ? ` · ${agentStatusText}` : ""}
                  </span>
                  <button
                    type="button"
                    className="font-medium text-primary hover:underline"
                    onClick={() => abortRef.current?.abort()}
                  >
                    Stop
                  </button>
                </div>
              )}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void sendMessage();
                }}
                className={`prompt-shell relative rounded-2xl px-2 pb-1.5 pt-2 ${planning ? "z-50" : ""}`}
              >
                <textarea
                  rows={1}
                  dir="auto"
                  value={input}
                  disabled={planning !== null}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void sendMessage();
                    }
                  }}
                  placeholder={
                    mode === "plan"
                      ? "Describe your idea — I will ask a few questions, then write a plan"
                      : mode === "agent"
                        ? "Give the agent a goal — it plans, builds, reviews and fixes on its own…"
                        : mode === "design"
                          ? "Describe the look you want — colours, fonts, layout…"
                          : "Describe what to build or change…"
                  }
                  className="field-sizing-content max-h-56 min-h-9 w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                  <div className="flex min-w-0 items-center gap-0.5">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label="More actions"
                          title="More actions"
                          className="prompt-icon"
                        >
                          <Plus className="size-4" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" side="top" sideOffset={8} className="w-44">
                        <DropdownMenuItem
                          disabled={busy}
                          onSelect={startNewChat}
                          className="gap-2 py-2"
                        >
                          <Plus className="size-4 text-muted-foreground" /> New chat
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => setSkillsOpen(true)}
                          className="gap-2 py-2"
                        >
                          <BookOpen className="size-4 text-muted-foreground" /> Skills
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => setSecretsModal({ open: true, requests: [] })}
                          className="gap-2 py-2"
                        >
                          <KeyRound className="size-4 text-muted-foreground" /> Project keys
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => setWorkbenchOpen(true)}
                          className="gap-2 py-2"
                        >
                          <PanelRightOpen className="size-4 text-muted-foreground" /> Workbench
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <ModelSelector
                      provider={provider}
                      model={model}
                      onSelect={(nextProvider, nextModel) => {
                        setProvider(nextProvider);
                        setModel(nextModel);
                      }}
                    />
                    <ModeSelector
                      mode={mode}
                      onSelect={(next) => {
                        setMode(next);
                        if (next === "design") {
                          setWorkbenchOpen(true);
                          setTab("preview");
                        }
                      }}
                      disabled={busy}
                    />
                    <PlatformSelector
                      platform={appPlatform}
                      onSelect={setAppPlatform}
                      disabled={busy}
                    />
                  </div>
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      disabled={enhancing || !input.trim() || busy}
                      onClick={() => void handleEnhance()}
                      title="Improve my prompt"
                      aria-label="Improve my prompt"
                      className="prompt-icon"
                    >
                      {enhancing ? (
                        <Loader2 className="size-4 animate-spin text-primary" />
                      ) : (
                        <Sparkles className="size-4" />
                      )}
                    </button>
                    <VoiceInput
                      disabled={busy || planning !== null}
                      onText={(spoken) =>
                        setInput((current) =>
                          current.trim() ? `${current.trimEnd()} ${spoken}` : spoken,
                        )
                      }
                    />
                    {streaming ? (
                      <button
                        type="button"
                        title="Stop generating"
                        aria-label="Stop generating"
                        onClick={() => abortRef.current?.abort()}
                        className="prompt-icon text-foreground"
                      >
                        <Square className="size-3.5 fill-current" />
                      </button>
                    ) : (
                      <button
                        type="submit"
                        aria-label="Send"
                        title="Send"
                        disabled={!input.trim() || planning !== null}
                        className="prompt-icon enabled:text-primary"
                      >
                        <SendHorizontal className="size-4" />
                      </button>
                    )}
                  </div>
                </div>
              </form>
            </div>
          </div>
        </main>
      </div>

      {workbenchOpen && (
        <div className="fixed inset-0 z-30 overflow-hidden bg-background lg:static lg:z-auto lg:w-[54%] lg:shrink-0 lg:rounded-2xl lg:ring-1 lg:ring-border">
          <WorkbenchPanel
            designMode={mode === "design"}
            onDesignModeChange={(active) => setMode(active ? "design" : "build")}
            onDesignEdit={(instruction) => void sendMessage(instruction, "design")}
            onFixErrors={(report) =>
              void sendMessage(
                `The preview shows these runtime errors. Find the cause and fix the files:\n\n${report}`,
                "build",
              )
            }
            onFixBuild={(report) =>
              void sendMessage(
                `The GitHub Actions build of this app failed. Find the cause in this build log and fix the project files so the build passes:\n\n${report}`,
                "build",
              )
            }
            buildRequests={buildRequests}
            files={files}
            liveFiles={live?.files ?? null}
            livePath={live?.path ?? ""}
            streaming={streaming}
            tab={tab}
            onTabChange={setTab}
            projectId={projectId}
            projectName={projectName}
            onRename={setProjectName}
            dirty={dirty}
            saving={saving}
            persisted={persisted}
            secretCount={secretNames.length}
            onSave={() =>
              void saveProject().catch((error: unknown) =>
                toast.error(
                  error instanceof Error ? error.message : "Save failed; please try again",
                ),
              )
            }
            ensureProject={ensureProject}
            onReplaceFiles={setFiles}
            onUpdateFile={(path, content) =>
              setFiles((previous) => ({
                ...previous,
                [path]: {
                  ...(previous[path] ?? { path, language: inferLanguage(path) }),
                  content,
                },
              }))
            }
            onLoadProject={(id, name, next) => {
              projectIdRef.current = id;
              setProjectId(id);
              setProjectName(name);
              setFiles(next);
              setAppPlatform(inferAppPlatform(next));
              setSavedSnapshot(snapshotOf(name, next));
              setTab("preview");
              void refreshSecrets(id);
              void refreshCloud(id);
            }}
            onOpenSecrets={() => setSecretsModal({ open: true, requests: [] })}
            cloud={cloud}
            previewCloud={previewCloud}
            runCloud={runCloud}
            onClose={() => setWorkbenchOpen(false)}
          />
        </div>
      )}

      <ProjectSecretsModal
        open={secretsModal.open}
        requests={secretsModal.requests}
        ensureProject={ensureProject}
        onClose={() => setSecretsModal((current) => ({ ...current, open: false }))}
        onKeysChanged={setSecretNames}
      />

      <SkillsModal isOpen={skillsOpen} userId={user?.id} onClose={() => setSkillsOpen(false)} />
      <ProfileModal
        isOpen={profileOpen}
        profile={profile}
        onClose={() => setProfileOpen(false)}
        onSaved={() => void refreshProfile()}
        onSignOut={async () => {
          await signOut();
          setProfileOpen(false);
          void navigate({ to: "/" });
        }}
      />
    </div>
  );
}
