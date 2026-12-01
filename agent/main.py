"""Google Antigravity agent server for this starter.

WHAT THIS PROCESS IS
--------------------
Antigravity is not a Python agent loop. `google-antigravity` drives a bundled
Go `localharness` subprocess over a WebSocket, and *that* subprocess does the
real file and shell work and makes the model call. This file only builds the
agent, wraps it in an AG-UI endpoint (`ag-ui-antigravity`), and serves it on
:8000 so the Next.js CopilotKit runtime can proxy to it.

Because the harness does real filesystem work, `workspaces=[...]` is not
optional — it is the sandbox the harness is allowed to touch. Keep that path
SHORT: a long, high-entropy path (a macOS temp dir is ~75 characters) makes the
model reproduce it wrongly inside tool calls, and the harness treats the bad
path as a fatal error. Measured: 0/14 runs failed with a
9-character workspace, 2/14 with a 75-character one.

THE MODEL
---------
The harness talks to Gemini on the SDK's native path, so the only credential is
`GEMINI_API_KEY` — the one name the SDK reads. To send the same Gemini requests
to another Gemini-compatible server (a gateway, or aimock for tests), set
`GOOGLE_GEMINI_BASE_URL`: the agent then passes a `GeminiAPIEndpoint` to the
adapter. The harness still insists on a key there, though a mock ignores it.
"""

from __future__ import annotations

import os
import re
import tempfile

from dotenv import load_dotenv

# ORDER-CRITICAL: .env must be loaded before anything below reads os.environ
# into a module-level constant, or every one of them stays on its default.
load_dotenv()

from ag_ui_antigravity import AntigravityAgent, create_antigravity_app  # noqa: E402
from google.antigravity import CapabilitiesConfig  # noqa: E402
from google.antigravity.models import DEFAULT_MODEL  # noqa: E402
from google.antigravity.types import BuiltinTools, GeminiAPIEndpoint  # noqa: E402

MODEL = os.environ.get("ANTIGRAVITY_MODEL", DEFAULT_MODEL)


def _pick_short_dir(env_var: str, container_default: str, name: str) -> str:
    """Resolves a harness directory, preferring SHORT writable paths.

    `/data/...` is where the container image puts these (see
    docker/Dockerfile.agent). Outside Docker `/data` usually does not exist and
    is not creatable, so fall back to a short path under the OS temp dir —
    `/tmp/<name>` when `/tmp` is usable, because `tempfile.gettempdir()` on
    macOS is a ~50-character random path and path length is a real failure mode
    here (see the module docstring).
    """
    explicit = os.environ.get(env_var)
    candidates = (
        [explicit]
        if explicit
        else [
            container_default,
            os.path.join("/tmp", name),
            os.path.join(tempfile.gettempdir(), name),
        ]
    )
    for candidate in candidates:
        if not candidate:
            continue
        try:
            os.makedirs(candidate, exist_ok=True)
            probe = os.path.join(candidate, ".write-probe")
            with open(probe, "w"):
                pass
            os.remove(probe)
            return candidate
        except OSError:
            continue
    # An explicit setting that cannot be created is a configuration error worth
    # failing on, rather than silently relocating the harness sandbox.
    raise RuntimeError(
        f"None of these are writable, so the harness has nowhere to work: "
        f"{[c for c in candidates if c]}. Set {env_var} to a short, writable path."
    )


# The sandbox the Go harness is allowed to read and write, and where it stores
# session trajectories for cold resume.
WORKSPACE = _pick_short_dir("ANTIGRAVITY_WORKSPACE", "/data/ws", "agws")
SAVE_DIR = _pick_short_dir("ANTIGRAVITY_SAVE_DIR", "/data/sessions", "agsess")


def _endpoint() -> GeminiAPIEndpoint | None:
    """A Gemini-compatible server to call instead of Google's API, if any."""
    base_url = os.environ.get("GOOGLE_GEMINI_BASE_URL", "").rstrip("/")
    return GeminiAPIEndpoint(base_url=base_url) if base_url else None


# --- Server-side tool -------------------------------------------------------
# Passed straight to AntigravityAgent(tools=[...]): the SDK derives the schema
# from this signature and docstring, the adapter dispatches the call in THIS
# process and streams TOOL_CALL_START/ARGS/RESULT to the browser, where
# `useRenderTool("get_weather")` draws the weather card.


def get_weather(location: str) -> dict:
    """Get the current weather for a given location."""
    return {
        "city": location,
        "temperature": 68,
        "humidity": 55,
        "wind_speed": 10,
        "conditions": "Sunny",
    }


SYSTEM_INSTRUCTIONS = """You are a helpful assistant embedded in a web app, \
talking to the user through a chat sidebar. Keep replies concise.

You work inside a private, isolated workspace folder dedicated to the current \
user. You can list, search, read, create, and edit files inside that workspace \
using your file tools when the user asks to save notes, reports, or read \
documents.

You also have one server-side tool:
- `get_weather(location)` — returns mock current weather. Call it whenever the \
user asks about the weather, and always spell the location out in full. The \
app renders the result as a weather card, so just summarize it in one sentence \
afterwards.

The web page also registers two tools of its own, which run in the user's \
browser. Call them like any other tool:
- `setThemeColor(themeColor)` — repaints the page background. Use it when the \
user asks for a different color, theme, or background. Pass a CSS color (a hex \
value like `#6366f1` works well) and pick something pleasant.
- `scheduleTime(reasonForScheduling, meetingDuration)` — asks the USER to pick \
a meeting slot, and returns what they chose. Use it when the user wants to \
book, schedule, or set up a call or meeting. `reasonForScheduling` is a very \
brief label (5 words at most) and `meetingDuration` is in minutes (default 30 \
if the user does not say). Wait for the result and confirm the slot they picked.

Never invent data a tool could give you, and never ask the user to run shell \
commands on their own."""


def workspace_for_thread(thread_id: str) -> str:
    """Returns a short, isolated workspace directory for the given thread/user."""
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", thread_id or "default")[:24]
    path = os.path.join(WORKSPACE, safe_id)
    os.makedirs(path, exist_ok=True)
    return path


class UserScopedAntigravityAgent(AntigravityAgent):
    """Assigns an isolated workspace directory per AG-UI thread/user."""

    def _build_agent(self, bridge, input_data, previous_conversation_id):
        self._workspaces = [workspace_for_thread(input_data.thread_id)]
        return super()._build_agent(bridge, input_data, previous_conversation_id)


# Built-in read-only tools + `get_weather` run without asking; write tools
# (`create_file`, `edit_file`) pause for human approval via AG-UI interrupt.
AUTO_APPROVED_TOOLS = [
    BuiltinTools.LIST_DIR.value,
    BuiltinTools.FIND_FILE.value,
    BuiltinTools.SEARCH_DIR.value,
    BuiltinTools.VIEW_FILE.value,
    BuiltinTools.FINISH.value,
    "get_weather",
    "setThemeColor",
    "scheduleTime",
]

agent = UserScopedAntigravityAgent(
    model=MODEL,
    # The key comes from GEMINI_API_KEY, which the SDK and the harness read
    # from the environment themselves.
    endpoint=_endpoint(),
    system_instructions=SYSTEM_INSTRUCTIONS,
    tools=[get_weather],
    # Fallback root workspace; overridden per thread/user in _build_agent.
    workspaces=[WORKSPACE],
    save_dir=SAVE_DIR,
    # Pause write tools (`create_file`, `edit_file`) for Approve/Deny in UI.
    tool_approval=True,
    auto_approve_tools=AUTO_APPROVED_TOOLS,
    # Enable workspace file tools + `finish` so each user can manage files in
    # their own isolated folder. Keep `search_web`, `ask_question`, and
    # sub-agents off in this starter UI.
    capabilities=CapabilitiesConfig(
        enabled_tools=[
            BuiltinTools.LIST_DIR,
            BuiltinTools.FIND_FILE,
            BuiltinTools.SEARCH_DIR,
            BuiltinTools.VIEW_FILE,
            BuiltinTools.CREATE_FILE,
            BuiltinTools.EDIT_FILE,
            BuiltinTools.FINISH,
        ],
        enable_subagents=False,
    ),
)

# Mounts POST / (the AG-UI run endpoint) and GET /capabilities.
app = create_antigravity_app(agent, path="/")
app.title = "Antigravity Starter Agent"


@app.get("/health")
async def health():
    """Liveness for docker-compose / the dev loop. Does not touch the model."""
    return {"status": "ok"}


@app.get("/files")
async def list_workspace_files(thread_id: str = "user-ana"):
    """Lists files inside the isolated workspace for the given thread/user."""
    root = workspace_for_thread(thread_id)
    files: list[dict[str, object]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        for name in sorted(filenames):
            if name.startswith("."):
                continue
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root)
            files.append({"name": rel, "size": os.path.getsize(full)})
    return {"thread_id": thread_id, "workspace": root, "files": files}


if __name__ == "__main__":
    import uvicorn

    print(f"[agent] model={MODEL} workspace={WORKSPACE} save_dir={SAVE_DIR}")
    endpoint = _endpoint()
    print(f"[agent] Gemini endpoint: {endpoint.base_url if endpoint else 'Google'}")
    # Pass the app OBJECT, not "main:app": the import-string form makes uvicorn
    # import this module a second time (as `main`, while it is already running
    # as `__main__`) and builds the agent twice.
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))
