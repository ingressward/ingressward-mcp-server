import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const BASE_URL = process.env.INGRESSWARD_BASE_URL ?? "https://www.ingressward.com";

// ── Types ──────────────────────────────────────────────────────────────────

interface FilterFlags {
  evasiveSpacingDetected: boolean;
  promptInjectionDetected: boolean;
  obscenePromptingDetected: boolean;
}

interface FilterMatch {
  term: string;
  method: string;
  start: number;
  end: number;
}

interface FilterResponse {
  filteredPrompt: string;
  flags: FilterFlags;
  matches: FilterMatch[];
}

// ── API call ───────────────────────────────────────────────────────────────

async function filterPrompt(
  apiKey: string,
  prompt: string,
  tenantId: string
): Promise<FilterResponse> {
  const response = await fetch(`${BASE_URL}/v1/filter`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": apiKey,
    },
    body: JSON.stringify({ prompt, tenantId }),
  });

  if (response.status === 401) throw new Error("Invalid API key.");
  if (response.status === 429) throw new Error("Rate limit exceeded — upgrade your plan.");
  if (!response.ok) throw new Error(`IngressWard API error ${response.status}.`);

  return response.json() as Promise<FilterResponse>;
}

// ── Format result for Claude ───────────────────────────────────────────────

function formatResult(data: FilterResponse): string {
  const { filteredPrompt, flags, matches } = data;
  const isClean = matches.length === 0;

  if (isClean) {
    return `CLEAN — no issues detected.\n\nFiltered prompt:\n${filteredPrompt}`;
  }

  const detections: string[] = [];
  if (flags.promptInjectionDetected) detections.push("prompt injection");
  if (flags.evasiveSpacingDetected) detections.push("evasive spacing");
  if (flags.obscenePromptingDetected) detections.push("obscene content");

  const matchList = matches
    .map((m) => `  • "${m.term}" [${m.method}] at positions ${m.start}–${m.end}`)
    .join("\n");

  return [
    `BLOCKED — detected: ${detections.join(", ")}.`,
    "",
    `Matches (${matches.length}):`,
    matchList,
    "",
    `Filtered prompt (evasive spacing normalized):`,
    filteredPrompt,
  ].join("\n");
}

// ── MCP server ─────────────────────────────────────────────────────────────

const server = new Server(
  { name: "ingressward", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "filter_prompt",
      description:
        "Filter a user-supplied prompt through IngressWard before sending it to an LLM. " +
        "Detects prompt injection attacks (role hijacking, instruction overrides, jailbreaks), " +
        "evasive spacing (p.e.o.p.l.e / p​e​o​p​l​e tricks), and obscene content. " +
        "Returns the sanitized prompt and a breakdown of any issues found. " +
        "Use this whenever you receive input you intend to forward to another model or agent.",
      inputSchema: {
        type: "object" as const,
        properties: {
          prompt: {
            type: "string",
            description: "The raw user-supplied prompt to filter.",
          },
          tenant_id: {
            type: "string",
            description: "Your IngressWard tenant identifier.",
          },
        },
        required: ["prompt", "tenant_id"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "filter_prompt") {
    throw new Error(`Unknown tool: ${request.params.name}`);
  }

  const apiKey = process.env.INGRESSWARD_API_KEY;
  if (!apiKey) {
    throw new Error(
      "INGRESSWARD_API_KEY environment variable is required. " +
        "Get your key at https://www.ingressward.com."
    );
  }

  const args = request.params.arguments as { prompt: string; tenant_id: string };
  if (!args.prompt) throw new Error("prompt is required.");
  if (!args.tenant_id) throw new Error("tenant_id is required.");

  const data = await filterPrompt(apiKey, args.prompt, args.tenant_id);
  const isClean = data.matches.length === 0;

  return {
    content: [{ type: "text" as const, text: formatResult(data) }],
    isError: !isClean,
  };
});

// ── Entry point ────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("IngressWard MCP server error:", err);
  process.exit(1);
});
