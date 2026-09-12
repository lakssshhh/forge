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

// Gemini 3.x requires each step's FIRST assistant functionCall part to be
// echoed back with its `thought_signature` (snake_case in requests, camelCase
// in responses). @inngest/agent-kit@0.13.2 predates this: it drops signatures
// and splits one parallel function-call response into N separate content
// blocks, which Gemini 3 rejects because each block must carry exactly one
// signature on its first functionCall part. We normalize the request body here,
// right before it hits the wire. The bridge is scoped per network run and
// rebuilds every required signature from the raw responses it sees, so it works
// without patching node_modules (no postinstall fragility on Vercel).
interface GeminiRequestPart {
  text?: string;
  functionCall?: unknown;
  functionResponse?: unknown;
  thought_signature?: string;
}

interface GeminiRequestContent {
  role?: string;
  parts?: GeminiRequestPart[];
}

interface GeminiResponsePart {
  text?: string;
  functionCall?: unknown;
  thoughtSignature?: string;
}

function isFunctionCallOnlyBlock(content: GeminiRequestContent): boolean {
  if (!content) return false;
  return (
    content.role === "model" &&
    Array.isArray(content.parts) &&
    content.parts.length > 0 &&
    content.parts.every((part) => Boolean(part.functionCall))
  );
}

function createThoughtSignatureBridge() {
  // One entry per model function-call response, in conversation order. Each
  // response contributes exactly one batch; the batch carries the signature
  // Gemini attached to its FIRST functionCall part (parallel siblings come back
  // unsigned and stay unsigned).
  const batches: Array<{ signature?: string }> = [];

  return {
    collect(result: unknown) {
      const geminiResult = result as {
        candidates?: Array<{ content?: { parts?: GeminiResponsePart[] } }>;
      };
      const parts = (geminiResult?.candidates ?? []).flatMap(
        (candidate) => candidate?.content?.parts ?? []
      );
      if (parts.some((part) => part.functionCall)) {
        const signature = parts.find(
          (part) => part.functionCall && part.thoughtSignature
        )?.thoughtSignature;
        batches.push({ signature });
        console.log(
          `Captured Gemini thought_signature, batch #${batches.length}${
            signature ? "" : " (none on first call)"
          }.`
        );
      }
    },

    apply(body: unknown) {
      const bodyWithContents = body as { contents?: GeminiRequestContent[] };
      const contents = bodyWithContents?.contents ?? [];

      // Normalize: merge consecutive single-functionCall model blocks (which
      // came from one parallel response) back into a single "step" so the one
      // thought_signature Gemini attached to the first call is valid for the
      // whole block. Sequential steps are separated by functionResponse blocks,
      // so they are never merged and each keeps its own signature.
      const normalized: GeminiRequestContent[] = [];
      for (const content of contents) {
        const prev = normalized[normalized.length - 1];
        if (isFunctionCallOnlyBlock(content) && isFunctionCallOnlyBlock(prev)) {
          prev.parts!.push({ functionCall: content.parts![0].functionCall });
        } else {
          normalized.push({ ...content, parts: [...(content.parts ?? [])] });
        }
      }

      // Replay each batch's signature onto the first functionCall part of the
      // merged block that produced it. Blocks are aligned to batches from the
      // tail so history trimming at the front of the conversation cannot
      // scramble which signature belongs to which call.
      const fcBlocks = normalized.filter(
        (content) =>
          content.role === "model" &&
          (content.parts ?? []).some((part) => part.functionCall)
      );
      const needed = Math.min(fcBlocks.length, batches.length);
      for (let i = 0; i < needed; i++) {
        const block = fcBlocks[fcBlocks.length - 1 - i];
        const batch = batches[batches.length - 1 - i];
        const first = block.parts?.find((part) => part.functionCall);
        if (first && batch.signature && !first.thought_signature) {
          first.thought_signature = batch.signature;
        }
      }

      bodyWithContents.contents = normalized;
    },
  };
}

async function directAiRequest(
  model: DirectAiModel,
  body: unknown,
  bridge: ReturnType<typeof createThoughtSignatureBridge>
) {
  bridge.apply(body);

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
  const res = await fetch(url.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const result = await res.json();

  bridge.collect(result);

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

    const thoughtSignatureBridge = createThoughtSignatureBridge();

    (step.ai as unknown as {
      infer: (
        stepID: string,
        options: { model: DirectAiModel; body: unknown }
      ) => Promise<unknown>;
    }).infer = (stepID, options) =>
      step.run(stepID, () =>
        directAiRequest(options.model, options.body, thoughtSignatureBridge)
      );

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