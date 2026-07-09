import { Inngest } from "inngest";

console.log("INNGEST_DEV:", process.env.INNGEST_DEV);
console.log("INNGEST_BASE_URL:", process.env.INNGEST_BASE_URL);

export const inngest = new Inngest({
  id: "forge-app",
});