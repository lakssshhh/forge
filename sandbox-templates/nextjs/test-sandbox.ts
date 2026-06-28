import { Sandbox } from 'e2b'

async function main() {
  console.log('Creating sandbox...')
  const sandbox = await Sandbox.create('t7v3tv6tizqex51hkdo8')
  console.log('Sandbox created:', sandbox.sandboxId)

  // Start dev server in background
  console.log('Starting dev server in background...')
  sandbox.commands.run('bash /compile_page.sh', { timeoutMs: 0 }).catch(() => {})

  // Wait for server to boot
  console.log('Waiting 40 seconds...')
  await new Promise(r => setTimeout(r, 40000))

  // Check HTTP status only
  const check = await sandbox.commands.run(
    'curl -s -o /dev/null -w "%{http_code}" http://localhost:3000',
    { timeoutMs: 10000 }
  )
  console.log('Server HTTP status:', check.stdout)

  await sandbox.kill()
  console.log('Done.')
}

main().catch(console.error)