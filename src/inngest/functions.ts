// src/inngest/functions.ts
import { inngest } from "./client";
import { createAgent, openai } from '@inngest/agent-kit';

const codeWriterAgent = createAgent({
  name: 'Code writer',
  system:
    'You are an expert TypeScript programmer. Given a set of asks, you think step-by-step to plan clean, ' +
    'idiomatic TypeScript code, with comments and tests as necessary.' +
    'Do not respond with anything else other than the following XML tags:' +
    '- If you would like to write code, add all code within the following tags (replace $filename and $contents appropriately):' +
    "  <file name='$filename.ts'>$contents</file>",
    model: openai({ model: "gpt-4o", apiKey: process.env.OPENAI_API_KEY }),
});

export const processTask = inngest.createFunction(
  // ✅ Single-object signature — triggers key is correct for this SDK version
  { id: "process-task", triggers: [{ event: "app/task.created" }] },
  async ({ event, step }) => {
    const result = await step.run("handle-task", async () => {
      return { processed: true, id: event.data.id };
    });

    // ✅ await the agent call so output is AgentResult, not Promise<AgentResult>
    const { output } = await codeWriterAgent.run(
      'Write a typescript function that removes unnecessary whitespace',
    );

    console.log(output);

    await step.sleep("pause", "1s");

    return { message: `Task ${event.data.id} complete`, result };
  }
);