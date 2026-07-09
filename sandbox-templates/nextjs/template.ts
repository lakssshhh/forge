import { Template } from 'e2b'

export const template = Template()
  .fromImage('node:22-slim')
  .setUser('root')
  .setWorkdir('/')
  .runCmd('apt-get update && apt-get install -y curl && apt-get clean && rm -rf /var/lib/apt/lists/*')
  .copy('compile_page.sh', '/compile_page.sh')
  .runCmd('chmod +x /compile_page.sh')
  .setWorkdir('/home/user/nextjs-app')
  .runCmd('npx --yes create-next-app@15.3.4 . --yes')
  .runCmd('npx --yes shadcn@2.6.3 init --yes -b slate --force')
  .runCmd('npx --yes shadcn@2.6.3 add button input label card dialog select textarea tabs badge separator --yes')

  // --- Fix 3: guarantee shadcn's peer dependencies are actually installed ---
  // shadcn add writes component source files but doesn't reliably install
  // every npm package those components import (observed missing:
  // class-variance-authority). Don't depend on shadcn's install side
  // effect — install the full common set explicitly.
  .runCmd('npm install class-variance-authority tailwind-merge clsx lucide-react @radix-ui/react-slot')

  .runCmd('npm install tw-animate-css')
  .runCmd('mv /home/user/nextjs-app/* /home/user/ && rm -rf /home/user/nextjs-app')
  .setWorkdir('/home/user')

  // --- Fix 1: tsconfig "@/*" alias ---
  // create-next-app scaffolded assuming a src/ dir, but the mv step above
  // flattens everything up one level, so "./src/*" no longer exists.
  // Match the literal substring directly (more robust than matching the
  // whole "paths" block, which can silently fail on formatting differences).
  .runCmd('sed -i \'s|"./src/\\*"|"./*"|\' /home/user/tsconfig.json')

  // --- Fix 2: guarantee lib/utils.ts exists ---
  // shadcn init is supposed to create this, but in practice it doesn't
  // always land (observed: components/ui/*.tsx present, lib/ missing
  // entirely). Don't depend on shadcn's side effect — write it directly.
  .runCmd('mkdir -p /home/user/lib && cat > /home/user/lib/utils.ts << \'EOF\'\nimport { clsx, type ClassValue } from "clsx"\nimport { twMerge } from "tailwind-merge"\n\nexport function cn(...inputs: ClassValue[]) {\n  return twMerge(clsx(inputs))\n}\nEOF')

  .runCmd('npm install tw-animate-css')
  .runCmd('sed -i \'s|@import "tw-animate-css";||g\' /home/user/app/globals.css')
  .copy('ensure-use-client.cjs', '/home/user/ensure-use-client.cjs')
  .setWorkdir('/')
  .runCmd('chown -R user:user /home/user')
  .setUser('user')
  .setWorkdir('/home/user')

export const TEMPLATE_ID = 'yptn73x9lmbuu9xgt9e6'