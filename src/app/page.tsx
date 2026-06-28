"use client"

import { useTRPC } from "@/trpc/client";
import React from "react";

const Page = () => {
  const trpc = useTRPC();
  
  trpc.hello.queryOptions({ text: "from tRPC" });

  return (
    <div>
      <h1>tRPC Example</h1>
    </div>
  );
};

export default Page;