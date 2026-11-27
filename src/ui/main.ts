import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  SCHEMA_VERSION,
  type ContextLensPayload,
} from "../shared/types.ts";

const APP_VERSION = "0.1.0";

const connectionStatus = document.getElementById("connection-status");
const message = document.getElementById("message");
const schemaVersionCell = document.getElementById("schema-version");
const payloadStatusCell = document.getElementById("payload-status");

function setText(element: HTMLElement | null, text: string): void {
  // `textContent` only: payload strings are host-supplied and never trusted as HTML.
  if (element) element.textContent = text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPayload(value: unknown): value is ContextLensPayload {
  return (
    isRecord(value) &&
    typeof value.schemaVersion === "number" &&
    typeof value.status === "string"
  );
}

function renderPayload(raw: unknown): void {
  if (!isPayload(raw)) {
    setText(message, "The tool returned no context data.");
    setText(schemaVersionCell, "—");
    setText(payloadStatusCell, "—");
    return;
  }

  setText(schemaVersionCell, String(raw.schemaVersion));
  setText(payloadStatusCell, raw.status);

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    setText(
      message,
      `Unsupported payload schema (${raw.schemaVersion}, expected ${SCHEMA_VERSION}). Update the plugin.`,
    );
    return;
  }

  if (raw.status === "scaffold") {
    setText(message, "Scaffold payload received — the view is wired up correctly.");
    return;
  }

  setText(message, `Received a "${raw.status}" snapshot.`);
}

function applyHostContext(context: unknown): void {
  if (!isRecord(context)) return;

  if (typeof context.theme === "string") {
    applyDocumentTheme(context.theme as "light" | "dark");
  }

  const styles = context.styles;
  if (isRecord(styles) && isRecord(styles.variables)) {
    applyHostStyleVariables(
      styles.variables as Parameters<typeof applyHostStyleVariables>[0],
    );
  }
}

const app = new App({ name: "context-lens", version: APP_VERSION }, {});

// Handlers must be attached before `connect()` so early notifications are not lost.
app.ontoolinput = (params) => {
  const conversationId = params.arguments?.conversationId;
  setText(
    message,
    typeof conversationId === "string" && conversationId.length > 0
      ? `Loading conversation ${conversationId}…`
      : "Preparing a context snapshot…",
  );
};

app.ontoolresult = (result) => {
  if (result.isError) {
    setText(message, "The host reported an error while running the tool.");
    return;
  }
  renderPayload(result.structuredContent);
};

app.onhostcontextchanged = (context) => {
  applyHostContext(context);
};

async function start(): Promise<void> {
  try {
    await app.connect();
    setText(connectionStatus, "Connected to host");
    applyHostContext(app.getHostContext());
    setText(message, "Waiting for context data…");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    setText(connectionStatus, "Not connected");
    setText(message, `Could not connect to the host: ${reason}`);
  }
}

void start();
