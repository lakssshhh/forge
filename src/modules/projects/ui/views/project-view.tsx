"use client";

import Link from "next/link";
import { useAuth } from "@clerk/nextjs";
import { Suspense, useState } from "react";
import { EyeIcon, CodeIcon, CrownIcon } from "lucide-react";
import { ErrorBoundary } from "react-error-boundary";

import { Fragment } from "@/generated/prisma";
import { Button } from "@/components/ui/button";
import { UserControl } from "@/components/user-control";
import { FileExplorer } from "@/components/file-explorer";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";

import { FragmentWeb } from "../components/fragment-web";
import { ProjectHeader } from "../components/project-header";
import { MessagesContainer } from "../components/message-container";

interface Props {
  projectId: string;
}

export const ProjectView = ({ projectId }: Props) => {
  const { has } = useAuth();
  const hasProAccess = has?.({ plan: "pro" });

  const [activeFragment, setActiveFragment] = useState<Fragment | null>(null);
  const [tabState, setTabState] = useState<"preview" | "code">("preview");

  return (
    <div className="h-screen overflow-hidden">
      <ResizablePanelGroup
       orientation="horizontal"
        className="h-full w-full"
      >
        {/* Left Panel */}
        <ResizablePanel
          defaultSize={35}
          minSize={20}
          className="flex flex-col min-h-0"
        >
          <ErrorBoundary fallback={<p>Project header error</p>}>
            <Suspense fallback={<p>Loading project...</p>}>
              <ProjectHeader projectId={projectId} />
            </Suspense>
          </ErrorBoundary>

          <ErrorBoundary fallback={<p>Messages container error</p>}>
            <Suspense fallback={<p>Loading messages...</p>}>
              <MessagesContainer
                projectId={projectId}
                activeFragment={activeFragment}
                setActiveFragment={setActiveFragment}
              />
            </Suspense>
          </ErrorBoundary>
        </ResizablePanel>

        <ResizableHandle className="hover:bg-primary transition-colors" />

        {/* Right Panel */}
        <ResizablePanel
          defaultSize={65}
          minSize={50}
          className="flex flex-col min-h-0"
        >
          <Tabs
            value={tabState}
            onValueChange={(v) => setTabState(v as "preview" | "code")}
            className="flex flex-col h-full overflow-hidden"
          >
            <div className="flex items-center border-b p-2">
              <TabsList>
                <TabsTrigger value="preview">
                  <EyeIcon className="mr-2 h-4 w-4" />
                  Demo
                </TabsTrigger>

                <TabsTrigger value="code">
                  <CodeIcon className="mr-2 h-4 w-4" />
                  Code
                </TabsTrigger>
              </TabsList>

              <div className="ml-auto flex items-center gap-2">
                {!hasProAccess && (
                  <Button
                    size="sm"
                    variant="tertiary"
                    nativeButton={false}
                    render={<Link href="/pricing" />}
                  >
                    <CrownIcon className="mr-1 h-4 w-4" />
                    Upgrade
                  </Button>
                )}

                <UserControl />
              </div>
            </div>

            <TabsContent
              value="preview"
              className="mt-0 flex-1 overflow-hidden"
            >
              {activeFragment ? (
                <FragmentWeb data={activeFragment} />
              ) : (
                <div className="flex h-full items-center justify-center text-muted-foreground">
                  Generate something to see the preview.
                </div>
              )}
            </TabsContent>

            <TabsContent
              value="code"
              className="mt-0 flex-1 overflow-hidden"
            >
              {activeFragment?.files ? (
                <FileExplorer
                  files={activeFragment.files as Record<string, string>}
                />
              ) : (
                <div className="flex h-full items-center justify-center text-muted-foreground">
                  No files available.
                </div>
              )}
            </TabsContent>
          </Tabs>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
};