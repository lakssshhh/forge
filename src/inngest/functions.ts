import { z } from "zod";
import { Sandbox } from 'e2b';
import { NonRetriableError } from "inngest";
import { openai, createAgent, createTool, createNetwork, type Tool, createState, type Message } from '@inngest/agent-kit';
import { inngest } from "./client";
import { getSandbox, lastAssistantTextMessageContent } from './utils';
import { PROMPT } from '../prompt';
import { prisma } from "../lib/prisma";

const sandboxTimeout = 60 * 60 * 1000; // 1 hour (E2B Hobby tier max)

const FRAGMENT_TITLE_PROMPT = `
You are an assistant that generates a short, descriptive title for a code fragment based on its summary.
Respond with only the title text — no quotes, no punctuation at the end, no preamble.
Keep it to 3-6 words. Example: "Todo app with dark mode".
`;

const RESPONSE_PROMPT = `
You are an assistant that writes a short, friendly message to the user describing what was just built,
based on a technical summary. Respond with 1-2 sentences, conversational tone, no code, no markdown.
`;

// Shared OpenRouter config for lightweight one-shot generators
const openRouterModelConfig = {
  model: "openrouter/free",
  apiKey: process.env.OPENROUTER_API_KEY!,
  baseUrl: "https://openrouter.ai/api/v1/",
};

// Tool-driven coding agent uses a strong, healthy free tool-capable model so
// multi-turn tool calls inspect valid files and emit complete code cleanly.
// Allow override via OPENROUTER_TOOL_MODEL for easy model swaps/testing.
const openRouterToolModelConfig = {
  ...openRouterModelConfig,
  model: process.env.OPENROUTER_TOOL_MODEL || "nvidia/nemotron-3.5-super-vl:free",
};

// Keep each step.run safely under Vercel's 60s function timeout cap.
const AI_REQUEST_TIMEOUT_MS = Number(process.env.AI_REQUEST_TIMEOUT_MS) || 50_000;
const AI_STEP_BUDGET_MS = Number(process.env.AI_STEP_BUDGET_MS) || 55_000;

// Mirrors the direct-fetch branch in @inngest/agent-kit so model calls run
// from the function's own runtime instead of Inngest Cloud's AI gateway,
// which fails on this project's model providers.
interface DirectAiModel {
  url?: string;
  format?: string;
  authKey?: string;
  onCall?: (model: DirectAiModel, body: unknown) => void;
}

// Upstream free-tier providers can return 429/503 under burst load.
// Keep tool payloads bounded and retry once with backoff on 429/503.
const MAX_TOOL_OUTPUT_CHARS = 2000;

function truncate(text: string, limit = MAX_TOOL_OUTPUT_CHARS) {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + `\n... [truncated ${text.length - limit} chars]`;
}

async function directAiRequest(model: DirectAiModel, body: unknown) {
  const modelCopy = { ...model };
  model.onCall?.(modelCopy, body);

  const url = new URL(modelCopy.url || "");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  switch (modelCopy.format) {
    case "openai-chat":
      headers["Authorization"] = `Bearer ${modelCopy.authKey ?? ""}`;
      break;
    case "azure-openai":
      headers["api-key"] = modelCopy.authKey ?? "";
      break;
    case "anthropic":
      headers["x-api-key"] = modelCopy.authKey ?? "";
      headers["anthropic-version"] = "2023-06-01";
      break;
  }
  let currentBody = body;

  const startedAt = Date.now();
  const MAX_ATTEMPTS = 2;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const remainingBudgetMs = AI_STEP_BUDGET_MS - (Date.now() - startedAt);
    const requestTimeoutMs = Math.min(AI_REQUEST_TIMEOUT_MS, remainingBudgetMs);
    if (requestTimeoutMs < 5_000) {
      throw new Error("AI request step time budget exhausted");
    }

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(currentBody),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (err) {
      const isTimeout =
        (err instanceof Error &&
          (err.name === "TimeoutError" || err.name === "AbortError")) ||
        (err instanceof DOMException && err.name === "TimeoutError");
      if (isTimeout) {
        const timeoutErr = new Error(
          `AI request timed out after ${Math.round(requestTimeoutMs / 1000)}s`
        );
        (timeoutErr as Error & { name: string }).name = "TimeoutError";
        throw timeoutErr;
      }
      throw new Error(
        `AI request failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (res.ok) return res.json();

    const text = await res.text();

    if (
      res.status === 401 ||
      res.status === 402 ||
      res.status === 403 ||
      (res.status === 429 && /free-models-per-day|quota|insufficient|credit/i.test(text))
    ) {
      throw new NonRetriableError(
        `AI provider quota/auth error (${res.status}): ${text.slice(0, 240)}`
      );
    }

    if ((res.status === 429 || res.status === 503 || res.status === 404) && attempt < MAX_ATTEMPTS - 1) {
      const parsedBody =
        typeof currentBody === "object" && currentBody !== null
          ? (currentBody as Record<string, unknown>)
          : null;
      const canFallbackToAutoRouter =
        url.hostname === "openrouter.ai" &&
        parsedBody &&
        parsedBody.model !== "openrouter/free";

      if (canFallbackToAutoRouter) {
        console.log(
          `OpenRouter model ${String(parsedBody.model)} unavailable/rate-limited (${res.status}); retrying with openrouter/free`
        );
        currentBody = { ...parsedBody, model: "openrouter/free" };
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }

      const retryAfter = res.headers.get("retry-after");
      let waitMs = 5000;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        if (!Number.isNaN(seconds)) waitMs = seconds * 1000;
      } else {
        const match = text.match(/try again in ([\d.]+)s/i);
        if (match) waitMs = Math.ceil(Number(match[1]) * 1000);
      }
      // Keep the sleep plus second attempt well under Vercel's 60s function cap.
      waitMs = Math.min(waitMs + 500, 5000);
      console.log(
        `AI provider rate limited/loading (${res.status}); retrying in ${Math.round(waitMs / 1000)}s`
      );
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    if (res.status === 429 || res.status === 503) {
      throw new Error(
        `AI provider unavailable after ${MAX_ATTEMPTS} attempts (${res.status}): ${text.slice(0, 160)}`
      );
    }

    throw new Error(`AI request failed (${res.status}): ${text.slice(0, 300)}`);
  }
}

interface AgentState {
  summary: string;
  files: { [path: string]: string };
};

function formatTaskErrorMessage(err: unknown) {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err ?? "");
  if (/free-models-per-day|quota|insufficient|credit|402/i.test(message)) {
    return "AI provider daily free quota reached. Please try again after the daily reset or add OpenRouter credits.";
  }
  if (/SandboxNotFoundError|Paused sandbox .* not found/i.test(message)) {
    return "The code sandbox expired before the task finished. Please try again.";
  }
  return "Something went wrong. Please try again.";
}

export const processTask = inngest.createFunction(
  {
    id: "process-task",
    triggers: [{ event: "app/task.created" }],
    retries: 2,
    onFailure: async ({ event, error, step }) => {
      const projectId = (event.data.event?.data as { projectId?: string } | undefined)?.projectId;
      console.error("process-task failed permanently:", error);
      if (!projectId) return;

      await step.run("save-permanent-error", async () => {
        const latest = await prisma.message.findFirst({
          where: { projectId },
          orderBy: { createdAt: "desc" },
        });
        if (latest?.role === "ASSISTANT") return latest;

        return await prisma.message.create({
          data: {
            projectId,
            content: formatTaskErrorMessage(error),
            role: "ASSISTANT",
            type: "ERROR",
          },
        });
      });
    },
  },
  async ({ event, step }) => {

    const sandboxId = await step.run("create-sandbox", async () => {
      const sandbox = await Sandbox.create(process.env.E2B_TEMPLATE_ID!, {
        timeoutMs: sandboxTimeout,
      });
      return sandbox.sandboxId;
    });

    await step.run("launch-dev-server", async () => {
      const sandbox = await getSandbox(sandboxId);
      await sandbox.commands.run('bash /compile_page.sh', {
        background: true,
        timeoutMs: 0,
      });
    });

    await step.sleep("wait-for-dev-server", "25s");

    await step.run("check-dev-server", async () => {
      const sandbox = await getSandbox(sandboxId);
      const check = await sandbox.commands.run(
        'curl -s -o /dev/null -w "%{http_code}" http://localhost:3000',
        { timeoutMs: 10000 }
      );
      return { status: check.stdout };
    });

    const previousMessages = await step.run("get-previous-messages", async () => {
      const formattedMessages: Message[] = [];

      const messages = await prisma.message.findMany({
        where: {
          projectId: event.data.projectId,
          type: "RESULT",
        },
        orderBy: { createdAt: "desc" },
        take: 3,
      });

      for (const message of messages) {
        formattedMessages.push({
          type: "text",
          role: message.role === "ASSISTANT" ? "assistant" : "user",
          content: message.content,
        });
      }

      return formattedMessages.reverse();
    });

    const state = createState<AgentState>(
      {
        summary: "",
        files: {},
      },
      {
        messages: previousMessages,
      }
    );

    const codeAgent = createAgent<AgentState>({
      name: "code-agent",
      description: "An expert coding agent",
      system: PROMPT,
      model: openai({
        ...openRouterToolModelConfig,
        defaultParameters: {
          temperature: 0.1,
          max_tokens: 16384,
        } as never,
      }),
      tools: [
        createTool({
          name: "terminal",
          description: "Use the terminal to run commands",
          parameters: z.object({
            command: z.string(),
          }),
          handler: async ({ command }, { step }) => {
            return await step?.run("terminal", async () => {
              const buffers = { stdout: "", stderr: "" };
              try {
                const sandbox = await getSandbox(sandboxId);
                const result = await sandbox.commands.run(command, {
                  onStdout: (data: string) => { buffers.stdout += data; },
                  onStderr: (data: string) => { buffers.stderr += data; },
                });
                return truncate(result.stdout, MAX_TOOL_OUTPUT_CHARS);
              } catch (e) {
                console.error(`Command failed: ${e}\nstdout: ${buffers.stdout}\nstderr: ${buffers.stderr}`);
                return `Command failed: ${e}\nstdout: ${truncate(buffers.stdout, MAX_TOOL_OUTPUT_CHARS)}\nstderr: ${truncate(buffers.stderr, MAX_TOOL_OUTPUT_CHARS)}`;
              }
            });
          },
        }),
        createTool({
          name: "createOrUpdateFiles",
          description: "Create or update files in the sandbox",
          parameters: z.object({
            files: z.array(z.object({
              path: z.string(),
              content: z.string(),
            })),
          }),
          handler: async ({ files }, { step, network }: Tool.Options<AgentState>) => {
            if (!Array.isArray(files) || files.length === 0) {
              return "Error: files must be a non-empty array of { path, content }";
            }

            const normalizedFiles = files.map((file) => ({
              path: file.path.replace(/^\/home\/user\/+/, "").replace(/^\/+/, ""),
              content: file.content,
            }));

            const newFiles = await step?.run("createOrUpdateFiles", async () => {
              try {
                const updatedFiles = { ...(network.state.data.files || {}) };
                const sandbox = await getSandbox(sandboxId);
                for (const file of normalizedFiles) {
                  await sandbox.files.write(file.path, file.content);
                  updatedFiles[file.path] = file.content;
                }
                return updatedFiles;
              } catch (e) {
                return "Error: " + e;
              }
            });

            if (newFiles && typeof newFiles === "object") {
              network.state.data.files = newFiles;
              return `Updated ${normalizedFiles.length} file(s): ${normalizedFiles.map((f) => f.path).join(", ")}`;
            }
            return String(newFiles ?? "Failed to update files");
          },
        }),
        createTool({
          name: "readFiles",
          description: "Read files from the sandbox",
          parameters: z.object({
            files: z.array(z.string()),
          }),
          handler: async ({ files }, { step }) => {
            return await step?.run("readFiles", async () => {
              const sandbox = await getSandbox(sandboxId);
              const contents = [];
              for (const file of files) {
                try {
                  const content = await sandbox.files.read(file);
                  contents.push({ path: file, content: truncate(content, MAX_TOOL_OUTPUT_CHARS) });
                } catch (e) {
                  contents.push({ path: file, error: String(e) });
                }
              }
              return JSON.stringify(contents);
            });
          },
        }),
      ],
      lifecycle: {
        onResponse: async ({ result, network }) => {
          const lastAssistantMessageText = lastAssistantTextMessageContent(result);
          const hasToolCalls = result.output.some((m) => m.type === "tool_call");

          console.log("================================");
          console.log("Assistant Response:");
          console.log(lastAssistantMessageText);
          console.log("================================");

          if (lastAssistantMessageText && network) {
            const hasFiles = Object.keys(network.state.data.files || {}).length > 0;
            if (lastAssistantMessageText.includes("<task_summary>") || (!hasToolCalls && hasFiles)) {
              network.state.data.summary = lastAssistantMessageText;
            }
          }

          return result;
        },
      },
    });

    const network = createNetwork<AgentState>({
      name: "coding-agent-network",
      agents: [codeAgent],
      maxIter: 25,
      defaultState: state,
      router: async ({ network }) => {
        const summary = network.state.data.summary;
        if (summary) return;

        // Avoid burning maxIter turns if the model repeatedly replies with plain text and writes no files
        const hasFiles = Object.keys(network.state.data.files || {}).length > 0;
        const recentResults = network.state.results.slice(-2);
        if (
          !hasFiles &&
          recentResults.length >= 2 &&
          recentResults.every((r) => !r.output.some((m) => m.type === "tool_call"))
        ) {
          return;
        }

        return codeAgent;
      },
    });

    (step.ai as unknown as {
      infer: (
        stepID: string,
        options: { model: DirectAiModel; body: unknown }
      ) => Promise<unknown>;
    }).infer = (stepID, options) =>
      step.run(stepID, () => directAiRequest(options.model, options.body));

    let result: Awaited<ReturnType<typeof network.run>>;

    try {
      console.log("🚀 Starting agent...");

      result = await network.run(event.data.prompt, { state });

      console.log("✅ Agent finished");
     
      console.log("Summary:", result.state.data.summary);

    } catch (error) {
      console.error("Network run failed:", error);

      const normalizedError =
        error instanceof Error &&
        (error.name === "TimeoutError" || /timed? ?out|aborted due to timeout/i.test(error.message))
          ? new Error(`Generation timed out. ${error.message}`)
          : error;

      await step.run("save-error-result", async () => {
        return await prisma.message.create({
          data: {
            projectId: event.data.projectId,
            content: formatTaskErrorMessage(normalizedError),
            role: "ASSISTANT",
            type: "ERROR",
          },
        });
      });

      return {
        sandboxId,
        error: normalizedError instanceof Error ? normalizedError.message : "Unknown error",
        message: `Task ${event.data.id} failed`,
      };
    }

    // ---------------------------------------------------------------------
    // DETERMINISTIC "use client" BACKSTOP
    // Runs unconditionally after every successful agent run, regardless of
    // whether the agent remembered to add the directive itself. This is not
    // part of the agent's tool set — it's a pipeline-level guarantee.
    // ---------------------------------------------------------------------
    await step.run("ensure-use-client", async () => {
      const sandbox = await getSandbox(sandboxId);

      // Confirmed from template.ts: create-next-app output is moved so that
      // app/, components/, lib/ live directly under /home/user.
      const projectRoot = "/home/user";

      const validation = await sandbox.commands
        .run(`node /home/user/ensure-use-client.cjs ${projectRoot}`, {
          timeoutMs: 30000,
        })
        .catch((e) => ({ stdout: "", stderr: String(e), exitCode: 1 }));

      console.log("ensure-use-client stdout:", validation.stdout);
      if (validation.stderr) {
        console.log("ensure-use-client stderr:", validation.stderr);
      }

      return validation.stdout;
    });
    await step.run("debug-list-files", async () => {
      const sandbox = await getSandbox(sandboxId);
      const result = await sandbox.commands.run(
        "find /home/user -maxdepth 3 -not -path '*/node_modules/*' -not -path '*/.next/*'"
      );
      console.log("SANDBOX FILE TREE:\n", result.stdout);
      return result.stdout;
    });

    const filePaths = Object.keys(result.state.data.files || {});
    const effectiveSummary =
      result.state.data.summary ||
      (filePaths.length > 0
        ? `Built Next.js application files: ${filePaths.join(", ")}`
        : "");

    const fragmentTitleGenerator = createAgent({
      name: "fragment-title-generator",
      description: "Generates a short title for a code fragment",
      system: FRAGMENT_TITLE_PROMPT,
      model: openai({
        ...openRouterModelConfig,
        defaultParameters: {
          max_tokens: 1024,
        } as never,
      }),
    });

    const responseGenerator = createAgent({
      name: "response-generator",
      description: "Generates a friendly response message for the user",
      system: RESPONSE_PROMPT,
      model: openai({
        ...openRouterModelConfig,
        defaultParameters: {
          max_tokens: 1024,
        } as never,
      }),
    });

    let fragmentTitleOutput: Awaited<ReturnType<typeof fragmentTitleGenerator.run>>["output"] = [];
    let responseOutput: Awaited<ReturnType<typeof responseGenerator.run>>["output"] = [];

    if (effectiveSummary) {
      try {
        ({ output: fragmentTitleOutput } = await fragmentTitleGenerator.run(effectiveSummary));
      } catch (err) {
        console.warn("fragmentTitleGenerator failed; using default title:", err);
      }
      try {
        ({ output: responseOutput } = await responseGenerator.run(effectiveSummary));
      } catch (err) {
        console.warn("responseGenerator failed; using default response:", err);
      }
    }

    const generateFragmentTitle = () => {
      if (fragmentTitleOutput[0]?.type !== "text") return "Generated App";
      if (Array.isArray(fragmentTitleOutput[0].content)) {
        return fragmentTitleOutput[0].content.map((t) => t).join("");
      }
      return fragmentTitleOutput[0].content;
    };

    const generateResponse = () => {
      if (responseOutput[0]?.type !== "text") return "Here's what I built.";
      if (Array.isArray(responseOutput[0].content)) {
        return responseOutput[0].content.map((t) => t).join("");
      }
      return responseOutput[0].content;
    };

    const previewUrl = await step.run("get-preview-url", async () => {
      const sandbox = await getSandbox(sandboxId);
      return `https://${sandbox.getHost(3000)}`;
    });

    // Check if agent completed successfully (files must exist; summary has fallback above)
    const isError = filePaths.length === 0;

    if (isError) {
      console.error("Agent completed with error state:", {
        hasSummary: !!result.state.data.summary,
        fileCount: filePaths.length,
      });
    }

    await step.run("save-result", async () => {
      if (isError) {
        return await prisma.message.create({
          data: {
            projectId: event.data.projectId,
            content: "Something went wrong. Please try again.",
            role: "ASSISTANT",
            type: "ERROR",
          },
        });
      }

      return await prisma.message.create({
        data: {
          projectId: event.data.projectId,
          content: generateResponse(),
          role: "ASSISTANT",
          type: "RESULT",
          fragment: {
            create: {
              sandboxUrl: previewUrl,
              title: generateFragmentTitle(),
              files: result.state.data.files,
            },
          },
        },
      });
    });

    return {
      sandboxId,
      previewUrl,
      summary: result.state.data.summary,
      files: result.state.data.files,
      message: `Task ${event.data.id} complete`,
    };
  }
);