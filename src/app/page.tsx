"use client";

import { MeetingTimePicker } from "@/components/generative-ui/meeting-time-picker";
import { WeatherCard } from "@/components/weather";
import { AGENT_ID } from "@/agent";
import {
  CopilotChatConfigurationProvider,
  CopilotSidebar,
  useConfigureSuggestions,
  useFrontendTool,
  useHumanInTheLoop,
  useInterrupt,
  useRenderTool,
} from "@copilotkit/react-core/v2";
import React, { useCallback, useEffect, useState } from "react";
import { z } from "zod";

/**
 * What this page demonstrates, and what it deliberately does not.
 *
 * Antigravity keeps the conversation inside its Go harness process, keyed by
 * thread. It does not expose shared agent state to the client yet — there is
 * no STATE_DELTA and no writable state — so there is no `useAgent().setState`
 * demo here. What it does support, and what this page shows, is the tool
 * surface in all three directions:
 *
 *   1. a FRONTEND tool the agent calls in the browser (`setThemeColor`),
 *   2. a BACKEND tool the agent runs in Python, rendered here (`get_weather`),
 *   3. a HUMAN-IN-THE-LOOP tool that parks the run until you answer
 *      (`scheduleTime`).
 */
type WorkspaceFile = { name: string; size: number };

const PRESET_USERS = ["ana", "sandra", "finanzas"];

function ApprovalCard({
  toolName,
  args,
  onResolve,
}: {
  toolName: string;
  args: Record<string, unknown>;
  onResolve: (answer: { approved: boolean; message?: string }) => void;
}) {
  const [decided, setDecided] = useState<"approved" | "denied" | null>(null);

  const handle = (approved: boolean) => {
    setDecided(approved ? "approved" : "denied");
    onResolve(
      approved
        ? { approved: true }
        : { approved: false, message: "Acción rechazada por el usuario." },
    );
  };

  return (
    <div className="my-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-slate-900 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-amber-800">
          Aprobación requerida
        </span>
        <span className="rounded bg-amber-200/70 px-2 py-0.5 font-mono text-xs text-amber-950">
          {toolName}
        </span>
      </div>
      <pre className="mt-2 max-h-36 overflow-auto rounded bg-white/80 p-2 text-xs text-slate-700">
        {JSON.stringify(args, null, 2)}
      </pre>
      {decided ? (
        <p className="mt-2 text-xs font-medium text-slate-700">
          {decided === "approved" ? "✅ Aprobado" : "❌ Rechazado"}
        </p>
      ) : (
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={() => handle(true)}
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
          >
            Approve
          </button>
          <button
            type="button"
            onClick={() => handle(false)}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Deny
          </button>
        </div>
      )}
    </div>
  );
}

function WorkspaceContent({
  userId,
  setUserId,
  threadId,
}: {
  userId: string;
  setUserId: (id: string) => void;
  threadId: string;
}) {
  const [themeColor, setThemeColor] = useState("#6366f1");
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [workspacePath, setWorkspacePath] = useState(`/tmp/agws/${threadId}`);

  const refreshFiles = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/files?thread_id=${encodeURIComponent(threadId)}`,
        { cache: "no-store" },
      );
      if (!res.ok) return;
      const data = await res.json();
      setFiles(Array.isArray(data.files) ? data.files : []);
      if (data.workspace) setWorkspacePath(data.workspace);
    } catch {
      // ignore transient poll errors
    }
  }, [threadId]);

  useEffect(() => {
    refreshFiles();
    const timer = setInterval(refreshFiles, 4000);
    return () => clearInterval(timer);
  }, [refreshFiles]);

  // 1. Frontend tool — runs in the browser.
  useFrontendTool({
    name: "setThemeColor",
    description:
      "Repaint the page background. Also known as changing the theme or background color.",
    parameters: z.object({
      themeColor: z
        .string()
        .describe("A CSS color, e.g. #6366f1. Pick something pleasant."),
    }),
    handler: async ({ themeColor: next }) => {
      setThemeColor(next);
      return `Background is now ${next}.`;
    },
  });

  // 2. Backend tool rendering — `get_weather` lives in agent/main.py.
  useRenderTool({
    name: "get_weather",
    parameters: z.object({ location: z.string() }),
    render: ({ parameters }) => (
      <WeatherCard location={parameters.location} themeColor={themeColor} />
    ),
  });

  // 3. Human-in-the-loop tool — `scheduleTime`.
  useHumanInTheLoop<{ reasonForScheduling: string; meetingDuration: number }>({
    name: "scheduleTime",
    description:
      "Ask the user to pick a meeting slot. Returns the slot they chose.",
    parameters: z.object({
      reasonForScheduling: z
        .string()
        .describe("Why the meeting is happening. Very brief — 5 words."),
      meetingDuration: z.number().describe("Meeting length in minutes."),
    }),
    render: ({ status, respond, args }) => (
      <MeetingTimePicker status={status} respond={respond} {...args} />
    ),
  });

  // 4. Repo Doctor pattern: Approve / Deny write tools (`create_file`, `edit_file`).
  useInterrupt({
    agentId: AGENT_ID,
    enabled: (event) =>
      (event.value as { reason?: string } | undefined)?.reason ===
      "tool_approval",
    render: ({ interrupt, resolve }) => {
      const metadata = (interrupt?.metadata ?? {}) as {
        tool_name?: string;
        args?: Record<string, unknown>;
      };
      return (
        <ApprovalCard
          key={interrupt?.id}
          toolName={metadata.tool_name ?? "tool"}
          args={metadata.args ?? {}}
          onResolve={(answer) => {
            resolve(answer, interrupt?.id);
            setTimeout(refreshFiles, 800);
          }}
        />
      );
    },
  });

  useConfigureSuggestions({
    suggestions: [
      {
        title: "Mi carpeta privada",
        message: "Crea un archivo notas.md con mis pendientes de hoy y luego léelo.",
      },
      { title: "Frontend tool", message: "Make the background sea green." },
      {
        title: "Backend tool",
        message: "What's the weather in San Francisco?",
      },
      { title: "Human in the loop", message: "Book me an onboarding call." },
    ],
  });

  return (
    <main
      style={
        {
          "--copilot-kit-primary-color": themeColor,
        } as React.CSSProperties
      }
    >
      <div
        style={{ backgroundColor: themeColor }}
        className="min-h-screen flex justify-center items-center flex-col gap-4 p-6 transition-colors duration-300"
      >
        <div className="max-w-lg w-full rounded-xl bg-white/20 p-6 text-white backdrop-blur-sm space-y-5">
          <div>
            <h1 className="text-2xl font-bold">
              CopilotKit × Google Antigravity
            </h1>
            <p className="mt-2 text-sm text-white/90">
              Cada usuario tiene su carpeta aislada, aprobación humana antes de
              escribir archivos y vista en vivo de su espacio de trabajo.
            </p>
          </div>

          <div className="space-y-2 border-t border-white/25 pt-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-white/80">
              Usuario activo
            </p>
            <div className="flex flex-wrap gap-2">
              {PRESET_USERS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setUserId(preset)}
                  className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                    userId === preset
                      ? "bg-white text-slate-900 shadow"
                      : "bg-white/15 text-white hover:bg-white/25"
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
            <p className="text-xs text-white/85 font-mono">
              Thread: {threadId} · Carpeta: {workspacePath}
            </p>
          </div>

          <div className="space-y-2 border-t border-white/25 pt-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold uppercase tracking-wide text-white/80">
                Archivos en esta carpeta ({files.length})
              </p>
              <button
                type="button"
                onClick={refreshFiles}
                className="rounded bg-white/15 px-2.5 py-1 text-xs font-medium hover:bg-white/25"
              >
                Actualizar
              </button>
            </div>
            {files.length === 0 ? (
              <p className="text-xs text-white/75">
                Carpeta vacía. Pídele al asistente que cree un archivo y
                apruébalo en el chat.
              </p>
            ) : (
              <ul className="space-y-1 max-h-40 overflow-auto">
                {files.map((f) => (
                  <li
                    key={f.name}
                    className="flex items-center justify-between rounded bg-black/20 px-3 py-1.5 text-xs font-mono"
                  >
                    <span>{f.name}</span>
                    <span className="text-white/70">{f.size} B</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
      <CopilotSidebar
        key={threadId}
        agentId={AGENT_ID}
        defaultOpen={true}
        labels={{
          modalHeaderTitle: `Asistente (${userId})`,
          welcomeMessageText: `👋 Hola ${userId}! Estás usando tu carpeta aislada (${threadId}).`,
        }}
      />
    </main>
  );
}

export default function CopilotKitPage() {
  const [userId, setUserId] = useState("ana");
  const threadId = `user-${userId}`;

  return (
    <CopilotChatConfigurationProvider agentId={AGENT_ID} threadId={threadId}>
      <WorkspaceContent
        userId={userId}
        setUserId={setUserId}
        threadId={threadId}
      />
    </CopilotChatConfigurationProvider>
  );
}
