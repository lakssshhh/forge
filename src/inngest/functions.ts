import { inngest } from "./client";
import { Sandbox } from 'e2b';
import { getSandbox } from './utils';

const sandboxTimeout = 5 * 60 * 1000; // 5 minutes

export const processTask = inngest.createFunction(
  { id: "process-task", triggers: [{ event: "app/task.created" }] },
  async ({ event, step }) => {

    // Step 1: Create sandbox
    const sandboxId = await step.run("create-sandbox", async () => {
      const sandbox = await Sandbox.create(process.env.E2B_TEMPLATE_ID!, {
        timeoutMs: sandboxTimeout,
      });
      return sandbox.sandboxId;
    });

    // Step 2: Start dev server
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

    // Step 3: Get preview URL
    const previewUrl = await step.run("get-preview-url", async () => {
      const sandbox = await getSandbox(sandboxId);
      return `https://${sandbox.getHost(3000)}`;
    });

    return { 
      sandboxId,
      previewUrl,
      message: `Task ${event.data.id} complete`
    };
  }
);