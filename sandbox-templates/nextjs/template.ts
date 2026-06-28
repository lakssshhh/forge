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
  .runCmd('npm install tw-animate-css')
  .runCmd('mv /home/user/nextjs-app/* /home/user/ && rm -rf /home/user/nextjs-app')
  .setWorkdir('/home/user')
  .runCmd('npm install tw-animate-css')
  .runCmd('sed -i \'s|@import "tw-animate-css";||g\' /home/user/app/globals.css')
  .setWorkdir('/')
  .runCmd('chown -R user:user /home/user')
  .setUser('user')
  .setWorkdir('/home/user')

export const TEMPLATE_ID = 'yptn73x9lmbuu9xgt9e6'