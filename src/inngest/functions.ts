import { z } from "zod";
import { Sandbox } from 'e2b';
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

// Shared Hugging Face config so all 3 agents point at the same model deployment
const hfModelConfig = {
  model: "Qwen/Qwen2.5-Coder-32B-Instruct",
  apiKey: process.env.HUGGING_FACE_API_KEY!,
  baseUrl: "https://router.huggingface.co/v1/",
};

// Qwen2.5-Coder-32B-Instruct has no function-calling support on HF's router,
// so the tool-driven code agent uses Qwen2.5-72B-Instruct (tool-capable)
// while the lightweight one-shot generators keep the Coder model.
const hfToolModelConfig = {
  ...hfModelConfig,
  model: "Qwen/Qwen2.5-72B-Instruct",
};

// Mirrors the direct-fetch branch in @inngest/agent-kit so model calls run
// from the function's own runtime instead of Inngest Cloud's AI gateway,
// which fails on this project's model providers.
interface DirectAiModel {
  url?: string;
  format?: string;
  authKey?: string;
  onCall?: (model: DirectAiModel, body: unknown) => void;
}

// HF Inference router cold-starts queued models, so requests can get 429/503
// while the model builds load in a shared queue. Keep tool payloads bounded
// and retry once with backoff on 429/503.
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
  const bodyStr = JSON.stringify(body);

  const MAX_ATTEMPTS = 2;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const res = await fetch(url.toString(), {
      method: "POST",
      headers,
      body: bodyStr,
    });
    if (res.ok) return res.json();

    const text = await res.text();

    if ((res.status === 429 || res.status === 503) && attempt < MAX_ATTEMPTS - 1) {
      const retryAfter = res.headers.get("retry-after");
      let waitMs = 25000;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        if (!Number.isNaN(seconds)) waitMs = seconds * 1000;
      } else {
        const match = text.match(/try again in ([\d.]+)s/i);
        if (match) waitMs = Math.ceil(Number(match[1]) * 1000);
      }
      // Keeps the sleep inside one step.run well under Vercel's ~60s cap.
      waitMs = Math.min(waitMs + 1000, 30000);
      console.log(
        `Hugging Face rate limited/loading (${res.status}); retrying in ${Math.round(waitMs / 1000)}s`
      );
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    if (res.status === 429 || res.status === 503) {
      throw new Error(
        `Hugging Face model unavailable after ${MAX_ATTEMPTS} attempts (${res.status}): ${text.slice(0, 160)}`
      );
    }

    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`AI request failed (${res.status}): ${text.slice(0, 200)}`);
    }
  }
}

interface AgentState {
  summary: string;
  files: { [path: string]: string };
};

export const processTask = inngest.createFunction(
  {
    id: "process-task",
    triggers: [{ event: "app/task.created" }],
    // Qwen serves via HF's OpenAI-compatible endpoint, which reads max_tokens
    // (not max_completion_tokens).
    retries: 10,
  },
  async ({ event, step }) => {

    const sandboxId = await step.run("create-sandbox", async () => {
      const sandbox = await Sandbox.create(process.env.E2B_TEMPLATE_ID!, {
        timeoutMs: sandboxTimeout,
      });
      return sandbox.sandboxId;
    });

    await step.run("start-dev-server", async () => {
      const sandbox = await getSandbox(sandboxId);
      sandbox.commands.run('bash /compile_page.sh', { timeoutMs: 0 }).catch(() => {});
      await new Promise(r => setTimeout(r, 30000));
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
        ...hfToolModelConfig,
        defaultParameters: {
          temperature: 0.1,
          max_tokens: 4096,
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
            const newFiles = await step?.run("createOrUpdateFiles", async () => {
              try {
                const updatedFiles = network.state.data.files || {};
                const sandbox = await getSandbox(sandboxId);
                for (const file of files) {
                  await sandbox.files.write(file.path, file.content);
                  updatedFiles[file.path] = file.content;
                }
                return updatedFiles;
              } catch (e) {
                return "Error: " + e;
              }
            });

            if (typeof newFiles === "object") {
              network.state.data.files = newFiles;
            }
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
              try {
                const sandbox = await getSandbox(sandboxId);
                const contents = [];
                for (const file of files) {
                  const content = await sandbox.files.read(file);
                  contents.push({ path: file, content: truncate(content, MAX_TOOL_OUTPUT_CHARS) });
                }
                return JSON.stringify(contents);
              } catch (e) {
                return "Error: " + e;
              }
            });
          },
        }),
      ],
      lifecycle: {
        onResponse: async ({ result, network }) => {
          const lastAssistantMessageText = lastAssistantTextMessageContent(result);

          console.log("================================");
          console.log("Assistant Response:");
          console.log(lastAssistantMessageText);
          console.log("================================");

          if (lastAssistantMessageText && network) {
            if (lastAssistantMessageText.includes("<task_summary>")) {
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
      maxIter: 15,
      defaultState: state,
      router: async ({ network }) => {
        const summary = network.state.data.summary;
        if (summary) return;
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

      await step.run("save-error-result", async () => {
        return await prisma.message.create({
          data: {
            projectId: event.data.projectId,
            content: "Something went wrong. Please try again.",
            role: "ASSISTANT",
            type: "ERROR",
          },
        });
      });

      return {
        sandboxId,
        error: error instanceof Error ? error.message : "Unknown error",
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

    const fragmentTitleGenerator = createAgent({
      name: "fragment-title-generator",
      description: "Generates a short title for a code fragment",
      system: FRAGMENT_TITLE_PROMPT,
      model: openai(hfModelConfig),
    });

    const responseGenerator = createAgent({
      name: "response-generator",
      description: "Generates a friendly response message for the user",
      system: RESPONSE_PROMPT,
      model: openai(hfModelConfig),
    });

    const { output: fragmentTitleOutput } = await fragmentTitleGenerator.run(
      result.state.data.summary
    );

    const { output: responseOutput } = await responseGenerator.run(
      result.state.data.summary
    );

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

    // Check if agent completed successfully
    const isError =
      !result.state.data.summary ||
      Object.keys(result.state.data.files || {}).length === 0;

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