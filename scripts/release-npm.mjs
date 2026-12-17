#!/usr/bin/env bun
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import stripAnsi from 'strip-ansi'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectDir = path.resolve(scriptDir, '..')
const releaseDir = path.join(projectDir, 'dist', 'release')
const npmOutDir = path.join(projectDir, 'dist', 'npm')
const REGISTRY = 'https://registry.npmjs.org/'
const NPM_CMD = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const BSK_CMD = process.platform === 'win32' ? 'bsk.cmd' : 'bsk'
const HOST_SLUG = `${process.platform}-${process.arch}`
const BROWSER_AUTH_TIMEOUT_MS = 180_000
const REGISTRY_WAIT_TIMEOUT_MS = 20 * 60 * 1000
const POLL_INTERVAL_MS = 10_000

const TARGET_ENV_BY_PLATFORM = {
  'win32-x64': 'bun-windows-x64',
  'win32-x64-baseline': 'bun-windows-x64-baseline',
  'linux-x64-baseline': 'bun-linux-x64-baseline',
  'linux-x64-musl': 'bun-linux-x64-musl',
  'linux-arm64-musl': 'bun-linux-arm64-musl',
}

function log(message) {
  process.stdout.write(`[release-npm] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[release-npm] WARN: ${message}\n`)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function cleanAnsi(text) {
  return stripAnsi(text)
}

function quoteWindowsArg(value) {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value
  return `"${value.replaceAll('"', '\\"')}"`
}

function launchFor(command, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const file = process.env.ComSpec || 'cmd.exe'
    const quoted = args.map(quoteWindowsArg).join(' ')
    return {
      file,
      args: ['/d', '/s', '/c', `"${command}" ${quoted}`],
      windowsVerbatimArguments: true,
    }
  }
  return { file: command, args, windowsVerbatimArguments: false }
}

function runSync(command, args, options = {}) {
  const launch = launchFor(command, args)
  log(`$ ${command} ${args.join(' ')}`)
  const result = spawnSync(launch.file, launch.args, {
    cwd: projectDir,
    env: process.env,
    stdio: 'inherit',
    ...(launch.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} exited with ${result.status}`)
  }
}

function runTool(command, args, options = {}) {
  const timeout = options.timeout ?? 60_000
  const maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024
  const launch = launchFor(command, args)
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let child
    try {
      child = spawn(launch.file, launch.args, {
        cwd: options.cwd ?? projectDir,
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(launch.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
      })
    } catch (error) {
      reject(error)
      return
    }
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`${command} timed out after ${timeout}ms`))
    }, timeout)
    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8')
      if (stdout.length > maxBuffer) {
        child.kill('SIGKILL')
        finish(new Error(`${command} output exceeded ${maxBuffer} bytes`))
      }
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8')
      if (stderr.length > maxBuffer) {
        child.kill('SIGKILL')
        finish(new Error(`${command} stderr exceeded ${maxBuffer} bytes`))
      }
    })
    child.on('error', error => finish(error))
    child.on('close', status => {
      if (status === 0) {
        finish(null, { stdout, stderr })
      } else {
        finish(
          new Error(
            `${command} exited with ${status}${stderr ? `: ${stderr.trim()}` : ''}`,
          ),
        )
      }
    })
  })
}

function commandExists(command) {
  const probe = process.platform === 'win32' ? 'where' : 'which'
  const launch = launchFor(probe, [command])
  const result = spawnSync(launch.file, launch.args, { stdio: 'ignore' })
  return !result.error && result.status === 0
}

function parseArgs(argv) {
  const options = {
    version: null,
    platforms: null,
    skipChecks: false,
    skipBuild: false,
    dryRun: false,
    manual: false,
    skipWait: false,
    browser: process.env.BSK_BROWSER || null,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--skip-checks') {
      options.skipChecks = true
    } else if (arg === '--skip-build') {
      options.skipBuild = true
    } else if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--manual') {
      options.manual = true
    } else if (arg === '--skip-wait') {
      options.skipWait = true
    } else if (arg === '--version') {
      options.version = argv[++index] ?? null
      if (!options.version) throw new Error('--version requires a value')
    } else if (arg === '--platforms') {
      options.platforms = argv[++index] ?? null
      if (!options.platforms) throw new Error('--platforms requires a value')
    } else if (arg === '--browser') {
      options.browser = argv[++index] ?? null
      if (!options.browser) throw new Error('--browser requires a value')
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: bun run release:npm [options]',
      '',
      'Options:',
      '  --version <x.y.z>     Release version (default: Makefile VERSION)',
      '  --platforms <list>    Comma-separated platform artifacts (default: host + win32-x64)',
      '  --skip-checks         Skip make release-check',
      '  --skip-build          Reuse existing dist/release artifacts',
      '  --dry-run             Build and prepare npm packages without publishing',
      '  --manual              Fall back to opening the auth URL without bsk automation',
      '  --browser <id|label>  Target bsk-connected browser for auth confirmation',
      '  --skip-wait           Do not wait for npm registry processing to finish',
      '  -h, --help            Show this help',
      '',
      'Environment:',
      '  BSK_BROWSER           Default bsk browser instance id or label',
      '  NPM_TOKEN             Override npm auth token from ~/.npmrc',
      '',
    ].join('\n'),
  )
}

function readMakefileVersion() {
  const makefile = fs.readFileSync(path.join(projectDir, 'Makefile'), 'utf8')
  const match = makefile.match(/^VERSION\s*:=\s*(\S+)\s*$/m)
  if (!match?.[1]) throw new Error('Could not find VERSION in Makefile')
  return match[1]
}

function replaceVersion(filePath, pattern, replacement) {
  const contents = fs.readFileSync(filePath, 'utf8')
  if (!pattern.test(contents)) {
    warn(`version reference not found in ${path.relative(projectDir, filePath)}`)
    return
  }
  fs.writeFileSync(filePath, contents.replace(pattern, replacement))
}

function updateVersionReferences(version) {
  const current = readMakefileVersion()
  if (current === version) return
  fs.writeFileSync(
    path.join(projectDir, 'Makefile'),
    fs
      .readFileSync(path.join(projectDir, 'Makefile'), 'utf8')
      .replace(/^VERSION\s*:=\s*\S+\s*$/m, `VERSION := ${version}`),
  )
  replaceVersion(
    path.join(projectDir, 'README.md'),
    /当前发布版本为 `\d+\.\d+\.\d+`/,
    `当前发布版本为 \`${version}\``,
  )
  replaceVersion(
    path.join(projectDir, 'docs', 'features', 'build-and-release.md'),
    /(\$ \.\/built-claude --version\r?\n)\d+\.\d+\.\d+ \(Claude Code\)/,
    `$1${version} (Claude Code)`,
  )
  log(`Updated version references: ${current} -> ${version}`)
}

function resolvePlatforms(optionValue) {
  const requested = optionValue
    ? optionValue
        .split(',')
        .map(value => value.trim())
        .filter(Boolean)
    : Array.from(
        new Set([HOST_SLUG, ...(HOST_SLUG === 'win32-x64' ? [] : ['win32-x64'])]),
      )
  if (requested.length === 0) throw new Error('No platforms specified')
  return requested
}

function buildArtifactPath(version, platform) {
  const extension = platform.startsWith('win32') ? '.exe' : ''
  return path.join(
    releaseDir,
    `claude-code-v${version}-${platform}${extension}`,
  )
}

function runReleaseChecks(version, skipChecks) {
  if (skipChecks) {
    log('Skipping release checks')
    return
  }
  if (commandExists('make')) {
    runSync('make', ['release-check'])
    return
  }
  warn('make is unavailable; running core release checks directly')
  runSync('bun', ['./scripts/check-changelog.mjs', version])
  runSync('bun', ['run', 'test:changelog'])
  runSync('bun', ['x', 'tsc', '--noEmit', '--pretty', 'false'])
  runSync('bun', ['run', 'lint'])
}

function buildTargets(version, platforms, skipBuild) {
  if (!skipBuild && process.platform !== 'win32') {
    const searchTools = launchFor('bun', ['./scripts/build-search-tools.mjs'])
    log('$ bun ./scripts/build-search-tools.mjs')
    const result = spawnSync(searchTools.file, searchTools.args, {
      cwd: projectDir,
      env: process.env,
      stdio: 'inherit',
      ...(searchTools.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
    })
    if (result.error || result.status !== 0) {
      warn('build-search-tools did not succeed; binaries keep built-in Glob/Grep')
    }
  }

  for (const platform of platforms) {
    const artifact = buildArtifactPath(version, platform)
    if (skipBuild) {
      if (!fs.existsSync(artifact)) {
        throw new Error(
          `Missing artifact for ${platform} at ${artifact}. Run without --skip-build.`,
        )
      }
      log(`Reusing ${path.relative(projectDir, artifact)}`)
    } else {
      let targetEnv
      if (platform !== HOST_SLUG) {
        targetEnv = TARGET_ENV_BY_PLATFORM[platform]
        if (!targetEnv) {
          throw new Error(
            `Unsupported target ${platform} on host ${HOST_SLUG}. Supported cross targets: ${Object.keys(TARGET_ENV_BY_PLATFORM).join(', ')}`,
          )
        }
      }
      runSync('bun', ['run', 'package:binary'], {
        env: {
          ...process.env,
          CLAUDE_CODE_VERSION: version,
          ...(targetEnv ? { CLAUDE_CODE_BINARY_TARGET: targetEnv } : {}),
        },
      })
      if (!fs.existsSync(artifact)) {
        throw new Error(`Expected artifact was not produced: ${artifact}`)
      }
    }

    if (platform === HOST_SLUG) {
      const size = fs.statSync(artifact).size
      if (size < 1_000_000) {
        throw new Error(`Host artifact looks invalid (${size} bytes): ${artifact}`)
      }
      const versionResult = spawnSync(artifact, ['--version'], {
        encoding: 'utf8',
      })
      if (versionResult.error || versionResult.status !== 0) {
        throw new Error(`Failed to run ${artifact} --version`)
      }
      const expected = `${version} (Claude Code)`
      if (!versionResult.stdout.includes(expected)) {
        throw new Error(
          `Version mismatch: expected "${expected}", got "${versionResult.stdout.trim()}"`,
        )
      }
      const helpResult = spawnSync(artifact, ['--help'], { stdio: 'ignore' })
      if (helpResult.error || helpResult.status !== 0) {
        throw new Error(`Failed to run ${artifact} --help`)
      }
      if (process.platform !== 'win32') {
        fs.chmodSync(artifact, 0o755)
      }
      const localBinary = path.join(
        projectDir,
        process.platform === 'win32' ? 'built-claude.exe' : 'built-claude',
      )
      fs.copyFileSync(artifact, localBinary)
      log(`Verified ${platform} artifact and copied to ${path.relative(projectDir, localBinary)}`)
    } else {
      log(`Staged ${platform} artifact ${path.relative(projectDir, artifact)}`)
    }
  }
}

function prepareNpmPackages(version, platforms) {
  runSync('bun', ['./scripts/prepare-npm-package.mjs', 'dist/release', 'dist/npm'], {
    env: { ...process.env, CLAUDE_CODE_VERSION: version },
  })

  const mainDir = path.join(npmOutDir, 'main')
  const mainManifest = JSON.parse(
    fs.readFileSync(path.join(mainDir, 'package.json'), 'utf8'),
  )
  const packageNames = []
  for (const platform of platforms) {
    const dir = path.join(npmOutDir, platform)
    if (!fs.existsSync(path.join(dir, 'package.json'))) {
      throw new Error(`Missing prepared npm package for ${platform}`)
    }
    packageNames.push(
      JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name,
    )
  }

  if (platforms.includes(HOST_SLUG)) {
    const scope = mainManifest.name.split('/')[0]
    const scopeDir = path.join(mainDir, 'node_modules', scope)
    fs.rmSync(path.join(mainDir, 'node_modules'), { recursive: true, force: true })
    fs.mkdirSync(scopeDir, { recursive: true })
    const linkPath = path.join(scopeDir, `${mainManifest.name.split('/')[1]}-${HOST_SLUG}`)
    const linkTarget = path.join(npmOutDir, HOST_SLUG)
    fs.symlinkSync(
      linkTarget,
      linkPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    try {
      const versionOut = spawnSync(
        'node',
        [path.join(mainDir, 'bin', 'claude.js'), '--version'],
        { encoding: 'utf8' },
      )
      if (
        versionOut.error ||
        versionOut.status !== 0 ||
        !versionOut.stdout.includes(`${version} (Claude Code)`)
      ) {
        throw new Error(
          `npm wrapper verification failed: ${versionOut.stdout ?? ''}${versionOut.stderr ?? ''}`,
        )
      }
      const helpOut = spawnSync(
        'node',
        [path.join(mainDir, 'bin', 'claude.js'), '--help'],
        { stdio: 'ignore' },
      )
      if (helpOut.error || helpOut.status !== 0) {
        throw new Error('npm wrapper --help failed')
      }
      log('Verified npm wrapper --version/--help')
    } finally {
      fs.rmSync(path.join(mainDir, 'node_modules'), {
        recursive: true,
        force: true,
      })
    }
  } else {
    warn(`Host platform ${HOST_SLUG} is not in the build list; skipping wrapper execution check`)
  }

  return { mainDir, mainManifest, packageNames }
}

function loadNpmInternals() {
  const candidates = []
  const globalRootResult = spawnSync(NPM_CMD, ['root', '-g'], {
    encoding: 'utf8',
  })
  if (
    !globalRootResult.error &&
    globalRootResult.status === 0 &&
    globalRootResult.stdout.trim()
  ) {
    candidates.push(path.join(globalRootResult.stdout.trim(), 'npm'))
  }
  const nodeDir = path.dirname(process.execPath)
  candidates.push(
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm'),
    path.join(nodeDir, 'node_modules', 'npm'),
  )

  for (const npmDir of candidates) {
    if (!fs.existsSync(path.join(npmDir, 'package.json'))) continue
    try {
      const req = createRequire(path.join(npmDir, 'package.json'))
      const npmVersion = JSON.parse(
        fs.readFileSync(path.join(npmDir, 'package.json'), 'utf8'),
      ).version
      return {
        libpub: req('libnpmpublish').publish,
        pack: req('libnpmpack'),
        npa: req('npm-package-arg'),
        npmFetch: req('npm-registry-fetch'),
        npmVersion,
      }
    } catch {
      continue
    }
  }
  throw new Error(
    'Could not locate npm internals (libnpmpublish). Make sure npm is installed.',
  )
}

function readNpmToken() {
  if (process.env.NPM_TOKEN) return process.env.NPM_TOKEN.trim()
  const npmrcPath = path.join(os.homedir(), '.npmrc')
  const npmrc = fs.readFileSync(npmrcPath, 'utf8')
  const match = npmrc.match(
    /^\s*\/\/registry\.npmjs\.org\/:_authToken\s*=\s*(.+?)\s*$/m,
  )
  if (!match?.[1]) {
    throw new Error(
      'No npm auth token found in ~/.npmrc (or NPM_TOKEN). Run `npm login --auth-type=web` once.',
    )
  }
  return match[1].replace(/^['"]|['"]$/g, '')
}

function makeRegistryClient(npmVersion, authToken) {
  return {
    registry: REGISTRY,
    '//registry.npmjs.org/:_authToken': authToken,
    access: 'public',
    defaultTag: 'latest',
    npmVersion,
    authType: 'web',
    npmCommand: 'publish',
    progress: false,
    foregroundScripts: false,
    cache: false,
    userAgent: `npm/${npmVersion} node/${process.version} ${process.platform} ${process.arch}`,
  }
}

async function fetchPackument(name) {
  const encoded = name.replace('/', '%2f')
  const response = await globalThis.fetch(`${REGISTRY}${encoded}?t=${Date.now()}`, {
    headers: { accept: 'application/json', 'cache-control': 'no-cache' },
  })
  if (response.status === 404) return null
  if (!response.ok) {
    throw new Error(`Registry lookup failed for ${name}: ${response.status}`)
  }
  return response.json()
}

async function registryHasVersion(name, version) {
  try {
    const packument = await fetchPackument(name)
    return Boolean(packument?.versions?.[version])
  } catch {
    return false
  }
}

async function runBsk(args, options = {}) {
  const result = await runTool(BSK_CMD, args, {
    timeout: options.timeout ?? 60_000,
  })
  return cleanAnsi(result.stdout)
}

async function runBskJson(args, options = {}) {
  const output = (await runBsk(args, options)).trim()
  try {
    return JSON.parse(output)
  } catch {
    const start = output.indexOf('{')
    const end = output.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(output.slice(start, end + 1))
    throw new Error(`bsk did not return JSON: ${output.slice(0, 300)}`)
  }
}

export async function resolveBskBrowser(preferred) {
  const browsers = await runBskJson(['browsers', '--json'], { timeout: 15_000 })
  if (!Array.isArray(browsers) || browsers.length === 0) {
    throw new Error(
      'No browser is connected to browser-skill (bsk). Open your logged-in Chrome with the browser-skill extension.',
    )
  }
  const target = preferred
    ? browsers.find(
        browser =>
          browser.instance_id === preferred ||
          browser.label === preferred ||
          browser.label?.toLowerCase() === preferred.toLowerCase(),
      )
    : (browsers.find(browser => browser.browser_name === 'chrome') ?? browsers[0])
  if (!target?.instance_id) {
    throw new Error(
      `bsk browser not found for selector "${preferred}". Connected: ${browsers
        .map(browser => `${browser.instance_id}${browser.label ? `(${browser.label})` : ''}`)
        .join(', ')}`,
    )
  }
  return target.instance_id
}

function extractVom(result) {
  return (
    result?.observation?.text ??
    result?.vom ??
    result?.data?.observation?.text ??
    ''
  )
}

function isAuthSuccessText(text) {
  return (
    /Authentication Successful/i.test(text) ||
    /You can close this tab/i.test(text) ||
    /authenticated successfully/i.test(text) ||
    /successfully (authenticated|authorized|approved)/i.test(text)
  )
}

function detectAuthPageError(text) {
  if (/Invalid or Expired Token/i.test(text)) {
    return 'npm auth link is invalid or expired'
  }
  if (
    /textbox "Username"/i.test(text) &&
    /textbox "Password"/i.test(text)
  ) {
    return 'The browser profile is not signed in to npmjs.com. Sign in once in that browser and retry.'
  }
  if (/heading "Sign In"/i.test(text) && /textbox "Username"/i.test(text)) {
    return 'The browser profile is not signed in to npmjs.com. Sign in once in that browser and retry.'
  }
  return null
}

function chooseAuthButton(text) {
  const candidates = []
  for (const match of text.matchAll(
    /^\s*@e(\d+)\s+(button|link)\s+"([^"]*)"/gm,
  )) {
    const label = match[3].trim()
    const lower = label.toLowerCase()
    if (
      /^(close notification|light mode|dark mode|npm|search|pro|teams|pricing|documentation|github|sign in|create account|forgot password|go to home page|show password)/.test(
        lower,
      )
    ) {
      continue
    }
    let score = 0
    if (/use (your )?(security key|passkey)|security key|passkey/.test(lower)) {
      score = 100
    } else if (
      /^(approve|authorize|confirm|allow|continue|verify|authenticate|submit|publish|yes)\b/.test(
        lower,
      )
    ) {
      score = 80
    } else if (/\b(approve|authorize|confirm|allow|verify|publish)\b/.test(lower)) {
      score = 60
    } else {
      continue
    }
    candidates.push({ ref: match[1], label, score })
  }
  candidates.sort((left, right) => right.score - left.score)
  return candidates[0] ?? null
}

export async function confirmAuthInBrowser(browserId, authUrl, state) {
  const scope = `npm-release-${process.pid}-${crypto.randomUUID().slice(0, 8)}`
  const startedAt = Date.now()
  try {
    let text = extractVom(
      await runBskJson([
        'open',
        '--browser',
        browserId,
        '--scope',
        scope,
        '--json',
        authUrl,
      ]),
    )
    let lastClick = { label: '', at: 0 }
    while (!state.done) {
      const pageError = detectAuthPageError(text)
      if (pageError) throw new Error(pageError)
      if (isAuthSuccessText(text)) return
      if (Date.now() - startedAt > BROWSER_AUTH_TIMEOUT_MS) {
        throw new Error('Timed out waiting for npm auth confirmation in browser')
      }

      const button = chooseAuthButton(text)
      if (button) {
        const now = Date.now()
        if (button.label !== lastClick.label || now - lastClick.at > 15_000) {
          await runBsk(['click', '--scope', scope, `@e${button.ref}`], {
            timeout: 30_000,
          })
          lastClick = { label: button.label, at: now }
          await sleep(1000)
        } else {
          await sleep(1000)
        }
      } else {
        await sleep(1000)
      }

      if (state.done) return
      try {
        text = extractVom(
          await runBskJson(['sync', '--scope', scope, '--json']),
        )
      } catch (error) {
        if (state.done) return
        if (/not logged in|Sign In|Username/i.test(String(error))) throw error
      }
    }
  } finally {
    await runBsk(['close', '--scope', scope], { timeout: 15_000 }).catch(
      () => {},
    )
  }
}

function openExternalBrowser(url) {
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref()
    } else if (process.platform === 'win32') {
      spawn('cmd.exe', ['/d', '/s', '/c', 'start', '', url], {
        stdio: 'ignore',
        detached: true,
        windowsVerbatimArguments: true,
      }).unref()
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
    }
  } catch {
    warn(`Open this URL manually: ${url}`)
  }
}

async function pollDoneUrl(doneUrl, opts, state) {
  const deadline = Date.now() + BROWSER_AUTH_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (state.browserError) throw state.browserError
    if (state.done) throw new Error('Authentication did not produce a token')
    try {
      const response = await opts.npmFetch(doneUrl, {
        ...opts.baseOpts,
        cache: false,
      })
      if (response.status === 200) {
        const content = await response.json()
        if (!content.token) throw new Error('npm web auth response missing token')
        return content.token
      }
      if (response.status === 202) {
        const retry = Number(response.headers.get('retry-after') || 2) * 1000
        await sleep(Math.max(retry, 1000))
        continue
      }
      throw new Error(`Unexpected npm web auth response: ${response.status}`)
    } catch (error) {
      if (state.browserError) throw state.browserError
      if (error?.statusCode === 401 || error?.statusCode === 404) throw error
      if (Date.now() >= deadline) break
      await sleep(1500)
    }
  }
  throw state.browserError ?? new Error('Timed out waiting for npm web auth token')
}

async function authenticateWithWeb({
  authUrl,
  doneUrl,
  browserId,
  manual,
  opts,
}) {
  log(`npm requires web confirmation: ${authUrl}`)
  const state = { done: false, browserError: null }
  let browserTask = null
  if (browserId && !manual) {
    log('Confirming npm auth in your logged-in browser via bsk...')
    browserTask = confirmAuthInBrowser(browserId, authUrl, state).then(
      () => {
        log('Browser confirmation page reported success')
      },
      error => {
        state.browserError = error
      },
    )
  } else {
    log('Opening npm auth URL in your browser (manual confirmation required)')
    openExternalBrowser(authUrl)
  }

  try {
    const token = await pollDoneUrl(doneUrl, opts, state)
    state.done = true
    if (browserTask) await browserTask
    return token
  } finally {
    state.done = true
    if (browserTask) await browserTask
  }
}

async function publishPackage({
  dir,
  manifest,
  version,
  npm,
  opts,
  browserId,
  manual,
}) {
  if (await registryHasVersion(manifest.name, version)) {
    log(`SKIP ${manifest.name}@${version} (already published)`)
    return 'skipped'
  }

  log(`Packing ${manifest.name}@${version}`)
  const tarball = await npm.pack(npm.npa(dir), {
    ...opts,
    dryRun: true,
    prefix: dir,
  })
  log(`Packed ${manifest.name} (${tarball.length} bytes)`)

  let otp
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      log(`Publishing ${manifest.name}@${version}${otp ? ' with web OTP' : ''}`)
      await npm.libpub(manifest, tarball, {
        ...opts,
        ...(otp ? { otp } : {}),
      })
      log(`Submitted ${manifest.name}@${version}`)
      return 'published'
    } catch (error) {
      if (error?.code === 'EOTP') {
        if (error.body?.authUrl && error.body?.doneUrl) {
          otp = await authenticateWithWeb({
            authUrl: error.body.authUrl,
            doneUrl: error.body.doneUrl,
            browserId,
            manual,
            opts: { npmFetch: npm.npmFetch, baseOpts: opts },
          })
          continue
        }
        if (otp) {
          otp = undefined
          continue
        }
        throw error
      }
      if (
        error?.code === 'E409' ||
        error?.statusCode === 409 ||
        /already been published|previously published/i.test(
          String(error?.message),
        )
      ) {
        const message = String(error?.message ?? '')
        if (
          await registryHasVersion(manifest.name, version) ||
          /previously published|already been published/i.test(message)
        ) {
          log(`SKIP ${manifest.name}@${version} (already published)`)
          return 'skipped'
        }
        if (/previously staged/i.test(message)) {
          log(`Waiting for in-flight publish of ${manifest.name}@${version}...`)
          const deadline = Date.now() + 120_000
          while (Date.now() < deadline) {
            await sleep(POLL_INTERVAL_MS)
            if (await registryHasVersion(manifest.name, version)) {
              log(`SKIP ${manifest.name}@${version} (published during wait)`)
              return 'skipped'
            }
          }
        }
      }
      if (error?.code === 'E401' || error?.statusCode === 401) {
        throw new Error(
          `npm authentication failed (401). Run \`npm login --auth-type=web\` and retry. Original: ${error.message}`,
        )
      }
      throw error
    }
  }
  throw new Error(`Failed to publish ${manifest.name}@${version} after retries`)
}

async function verifyRegistry(version, packageNames) {
  const deadline = Date.now() + REGISTRY_WAIT_TIMEOUT_MS
  let lastStatus = ''
  while (Date.now() < deadline) {
    const missing = []
    const notLatest = []
    for (const name of packageNames) {
      let packument = null
      try {
        packument = await fetchPackument(name)
      } catch {
        packument = null
      }
      if (!packument?.versions?.[version]) {
        missing.push(name)
      } else if (packument['dist-tags']?.latest !== version) {
        notLatest.push(name)
      }
    }
    if (missing.length === 0 && notLatest.length === 0) {
      log(`All packages are live on npm as latest ${version}`)
      return
    }
    const status = [
      missing.length > 0 ? `processing: ${missing.join(', ')}` : '',
      notLatest.length > 0 ? `not latest yet: ${notLatest.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join(' | ')
    if (status !== lastStatus) {
      log(status)
      lastStatus = status
    }
    await sleep(POLL_INTERVAL_MS)
  }
  throw new Error(
    `Timed out waiting for npm registry to expose version ${version}. Packages may still be processing; check \`npm view\` later.`,
  )
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const version = options.version ?? readMakefileVersion()
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid version: ${version}`)
  }
  if (options.version) {
    updateVersionReferences(version)
  } else {
    log(`Using Makefile VERSION ${version}`)
  }

  const platforms = resolvePlatforms(options.platforms)
  log(`Targets: ${platforms.join(', ')}`)

  runReleaseChecks(version, options.skipChecks)
  buildTargets(version, platforms, options.skipBuild)
  const prepared = prepareNpmPackages(version, platforms)

  if (options.dryRun) {
    log('Dry run complete; npm packages are ready under dist/npm')
    return
  }

  const npmInternals = loadNpmInternals()
  const authToken = readNpmToken()
  const publishOpts = makeRegistryClient(npmInternals.npmVersion, authToken)

  let browserId = null
  if (!options.manual) {
    browserId = await resolveBskBrowser(options.browser)
    log(`Using bsk browser ${browserId}`)
  }

  const packageDirs = [
    ...platforms.map(platform => ({
      dir: path.join(npmOutDir, platform),
      manifest: JSON.parse(
        fs.readFileSync(path.join(npmOutDir, platform, 'package.json'), 'utf8'),
      ),
    })),
    { dir: prepared.mainDir, manifest: prepared.mainManifest },
  ]

  const results = []
  for (const pkg of packageDirs) {
    const result = await publishPackage({
      dir: pkg.dir,
      manifest: pkg.manifest,
      version,
      npm: npmInternals,
      opts: publishOpts,
      browserId,
      manual: options.manual,
    })
    results.push({ name: pkg.manifest.name, result })
  }

  log(
    `Publish submitted: ${results
      .map(item => `${item.name} (${item.result})`)
      .join(', ')}`,
  )

  if (!options.skipWait) {
    await verifyRegistry(version, results.map(item => item.name))
  }
  log(`Release ${version} finished`)
}

if (import.meta.main) {
  main().catch(error => {
    process.stderr.write(`[release-npm] ERROR: ${error?.stack ?? error}\n`)
    process.exit(1)
  })
}
