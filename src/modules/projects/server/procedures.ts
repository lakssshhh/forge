import { z } from "zod";
import { generateSlug } from "random-word-slugs";
import { randomUUID } from "crypto";
import { TRPCError } from "@trpc/server";

import { prisma } from "@/lib/prisma";
import { inngest } from "@/inngest/client";
// import { consumeCredits } from "@/lib/usage";
import { protectedProcedure, createTRPCRouter } from "@/trpc/init";

export const projectsRouter = createTRPCRouter({
  getOne: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1, {
          message: "Id is required",
        }),
      }),
    )
    .query(async ({ input, ctx }) => {
      console.log("==========================================");
      console.log("🔥 GET ONE CALLED");
      console.log("User ID:", ctx.auth.userId);
      console.log("Project ID:", input.id);

      try {
        const existingProject = await prisma.project.findFirst({
          where: {
            id: input.id,
            userId: ctx.auth.userId,
          },
        });

        console.log("Database Result:");
        console.dir(existingProject, { depth: null });

        if (!existingProject) {
          console.log("❌ PROJECT NOT FOUND");

          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Project not found",
          });
        }

        console.log("✅ Returning project");
        console.log("==========================================");

        return existingProject;
      } catch (error) {
        console.error("🔥 GET ONE ERROR");
        console.error(error);
        throw error;
      }
    }),

  getMany: protectedProcedure.query(async ({ ctx }) => {
    console.log("==========================================");
    console.log("🔥 GET MANY CALLED");
    console.log("User:", ctx.auth.userId);

    const projects = await prisma.project.findMany({
      where: {
        userId: ctx.auth.userId,
      },
      orderBy: {
        updatedAt: "desc",
      },
    });

    console.log("Projects Found:", projects.length);
    console.log("==========================================");

    return projects;
  }),

  create: protectedProcedure
    .input(
      z.object({
        value: z
          .string()
          .min(1, { message: "Value is required" })
          .max(10000, { message: "Value is too long" }),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      try {
        console.log("==========================================");
        console.log("🔥 CREATE PROJECT");
        console.log("User:", ctx.auth.userId);

        // TEMPORARILY DISABLED
        // await consumeCredits();

        const createdProject = await prisma.project.create({
          data: {
            userId: ctx.auth.userId,
            name: generateSlug(2, {
              format: "kebab",
            }),
            messages: {
              create: {
                content: input.value,
                role: "USER",
                type: "RESULT",
              },
            },
          },
        });

        console.log("✅ Project Created:");
        console.dir(createdProject, { depth: null });

        console.log("📨 Sending Inngest Event...");

        await inngest.send({
          name: "app/task.created",
          data: {
            id: randomUUID(),
            prompt: input.value,
            projectId: createdProject.id,
          },
        });

        console.log("✅ Inngest Event Sent");
        console.log("==========================================");

        return createdProject;
      } catch (error) {
        console.error("🔥 CREATE ERROR");
        console.error(error);

        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to create project",
        });
      }
    }),
});