import { z } from 'zod';
import { baseProcedure, createTRPCRouter } from '../init';
import { projectsRouter } from '@/modules/projects/server/procedures';
import { messagesRouter } from '@/modules/messages/server/procedures';
import { usageRouter } from '@/modules/usage/server/procedures'; // add if/when this exists

export const appRouter = createTRPCRouter({
  hello: baseProcedure
    .input(
      z.object({
        text: z.string(),
      }),
    )
    .query((opts) => {
      return {
        greeting: `hello ${opts.input.text}`,
      };
    }),
  projects: projectsRouter,
  messages: messagesRouter,
  usage: usageRouter,
});

// export type definition of API
export type AppRouter = typeof appRouter;