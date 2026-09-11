import { z } from "zod";
import { Sandbox } from 'e2b';
import { gemini, createAgent, createTool, createNetwork, type Tool, createState, type Message } from '@inngest/agent-kit';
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

// Shared Gemini config so all 3 agents point at the same deployment
const geminiModelConfig = {
  model: "gemini-3.6-flash",
  apiKey: process.env.GEMINI_API_KEY!,
};

// Mirrors the direct-fetch branch in @inngest/agent-kit so Gemini calls run
// from the function's own runtime instead of Inngest Cloud's AI gateway,
// which 403s despite the key being valid.
interface DirectAiModel {
  url?: string;
  format?: string;
  authKey?: string;
  onCall?: (model: DirectAiModel, body: unknown) => void;
}

// Gemini 3.x requires every assistant functionCall part to be echoed back with
// its `thought_signature`. @inngest/agent-kit@0.13.2 drops these, so we track
// them here and inject them into the request body directly (the node_modules
// patch covers the same path; this guarantees it regardless of deployment).
const lastModelFunctionCallSignatures: string[] = [];

interface GeminiRequestContent {
  role?: string;
  parts?: Array<{ functionCall?: unknown; thought_signature?: string }>;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ functionCall?: unknown; thoughtSignature?: string }>;
    };
  }>;
}

async function directAiRequest(model: DirectAiModel, body: unknown) {
  const modelCopy = { ...model };
  model.onCall?.(modelCopy, body);

  const bodyWithContents = body as { contents?: GeminiRequestContent[] };
  for (const content of bodyWithContents?.contents || []) {
    if (content?.role !== "model") continue;
    for (const part of content?.parts || []) {
      if (part?.functionCall && !part.thought_signature && lastModelFunctionCallSignatures.length > 0) {
        part.thought_signature = lastModelFunctionCallSignatures.shift();
      }
    }
  }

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
  const res = await fetch(url.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const result = await res.json();

  const geminiResult = result as GeminiResponse;
  for (const candidate of geminiResult?.candidates || []) {
    for (const part of candidate?.content?.parts || []) {
      if (part?.functionCall && part.thoughtSignature) {
        lastModelFunctionCallSignatures.push(part.thoughtSignature);
      }
    }
  }

  return result;
}

interface AgentState {
  summary: string;
  files: { [path: string]: string };
};

export const processTask = inngest.createFunction(
  { id: "process-task", triggers: [{ event: "app/task.created" }] },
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
        take: 10,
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
      model: gemini({
        ...geminiModelConfig,
        defaultParameters: {
          generationConfig: {
            temperature: 0.1,
          },
        },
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
                return result.stdout;
              } catch (e) {
                console.error(`Command failed: ${e}\nstdout: ${buffers.stdout}\nstderr: ${buffers.stderr}`);
                return `Command failed: ${e}\nstdout: ${buffers.stdout}\nstderr: ${buffers.stderr}`;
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
                  contents.push({ path: file, content });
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
      model: gemini(geminiModelConfig),
    });

    const responseGenerator = createAgent({
      name: "response-generator",
      description: "Generates a friendly response message for the user",
      system: RESPONSE_PROMPT,
      model: gemini(geminiModelConfig),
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