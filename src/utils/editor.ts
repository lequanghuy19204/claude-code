import {
  type SpawnOptions,
  type SpawnSyncOptions,
  spawn,
  spawnSync,
} from 'child_process'
import memoize from 'lodash-es/memoize.js'
import { basename } from 'path'
import instances from '../ink/instances.js'
import { logForDebugging } from './debug.js'
import { whichSync } from './which.js'

function isCommandAvailable(command: string): boolean {
  return !!whichSync(command)
}

// GUI editors that open in a separate window and can be spawned detached
// without fighting the TUI for stdin. VS Code forks (cursor, windsurf, codium)
// are listed explicitly since none contain 'code' as a substring.
const GUI_EDITORS = [
  'code',
  'cursor',
  'windsurf',
  'codium',
  'subl',
  'atom',
  'gedit',
  'notepad++',
  'notepad',
]

// Editors that accept +N as a goto-line argument. The Windows default
// ('start /wait notepad') does not — notepad treats +42 as a filename.
const PLUS_N_EDITORS = /\b(vi|vim|nvim|nano|emacs|pico|micro|helix|hx)\b/

// VS Code and forks use -g file:line. subl uses bare file:line (no -g).
const VSCODE_FAMILY = new Set(['code', 'cursor', 'windsurf', 'codium'])

// Shell launchers that wrap the real editor binary in the configured command,
// e.g. the Windows default `start /wait notepad` or `cmd /c code`.
const SHELL_LAUNCHERS = new Set(['start', 'cmd', 'cmd.exe'])

export function tokenizeEditorCommand(editor: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let tokenStarted = false
  for (const char of editor.trim()) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      tokenStarted = true
    } else if (/\s/.test(char)) {
      if (tokenStarted || current.length > 0) {
        tokens.push(current)
        current = ''
        tokenStarted = false
      }
    } else {
      current += char
      tokenStarted = true
    }
  }
  if (tokenStarted || current.length > 0) tokens.push(current)
  return tokens
}

// A switch token such as `-w`, `--wait`, `/c` or `/wait`. POSIX absolute paths
// like `/usr/bin/code` contain another slash and are not switches.
function isSwitchToken(token: string): boolean {
  return (
    /^[-/]/.test(token) &&
    !token.slice(1).includes('/') &&
    !token.slice(1).includes('\\')
  )
}

/**
 * Split an editor command into the real editor executable and its arguments,
 * skipping shell launchers and their switches so `start /wait notepad` and
 * `cmd /c code` resolve to `notepad` and `code` respectively.
 */
export function resolveEditorTarget(editor: string): {
  executable: string
  args: string[]
} {
  const tokens = tokenizeEditorCommand(editor)
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]!
    if (
      token.length === 0 ||
      SHELL_LAUNCHERS.has(basename(token).toLowerCase()) ||
      isSwitchToken(token)
    ) {
      index++
      continue
    }
    break
  }
  const executable = tokens[index] ?? editor.trim()
  return { executable, args: tokens.slice(index + 1) }
}

/**
 * Classify the editor as GUI or not. Returns the matched GUI family name
 * for goto-line argv selection, or undefined for terminal editors.
 * Note: this is classification only — spawn the user's actual binary, not
 * this return value, so `code-insiders` / absolute paths are preserved.
 *
 * Uses basename so /home/alice/code/bin/nvim doesn't match 'code' via the
 * directory component. code-insiders → still matches 'code', /usr/bin/code →
 * 'code' → matches. Shell launcher prefixes (`start /wait notepad`) are
 * skipped so the Windows default editor is recognized as a GUI editor.
 */
export function classifyGuiEditor(editor: string): string | undefined {
  const { executable } = resolveEditorTarget(editor)
  const base = basename(executable).toLowerCase()
  if (process.platform === 'darwin' && base === 'open') return 'open'
  return GUI_EDITORS.find(g => base.includes(g))
}

const GUI_WAIT_FLAGS: Record<string, string> = {
  code: '-w',
  cursor: '--wait',
  windsurf: '--wait',
  codium: '--wait',
  subl: '--wait',
  atom: '--wait',
  gedit: '--wait',
  open: '-W',
}

const WAIT_FLAG_PATTERN = /(^|\s)(-w|--wait|-W|\/wait)(?=\s|$)/i

/**
 * Make a GUI editor command block until the edited file is closed so callers
 * can read the edited content back afterwards. Commands with wait flags
 * already set are left untouched.
 */
export function resolveEditorCommand(editor: string): string {
  const family = classifyGuiEditor(editor)
  const waitFlag = family ? GUI_WAIT_FLAGS[family] : undefined
  if (waitFlag) {
    if (WAIT_FLAG_PATTERN.test(editor)) return editor
    return `${editor} ${waitFlag}`
  }
  if (
    process.platform === 'win32' &&
    (family === 'notepad' || family === 'notepad++') &&
    !WAIT_FLAG_PATTERN.test(editor) &&
    !/^\s*(start|cmd|cmd\.exe)\b/i.test(editor)
  ) {
    // The empty title keeps `start` from treating a quoted executable path as
    // the window title.
    return `start "" /wait ${editor}`
  }
  return editor
}

/**
 * Build goto-line argv for a GUI editor. VS Code family uses -g file:line;
 * subl uses bare file:line; others don't support goto-line.
 */
function guiGotoArgv(
  guiFamily: string,
  filePath: string,
  line: number | undefined,
): string[] {
  if (!line) return [filePath]
  if (VSCODE_FAMILY.has(guiFamily)) return ['-g', `${filePath}:${line}`]
  if (guiFamily === 'subl') return [`${filePath}:${line}`]
  return [filePath]
}

/**
 * Append `.exe` when a Windows editor command names an extensionless binary
 * (e.g. `notepad` → `notepad.exe`) so it can be spawned without a shell.
 */
export function windowsEditorExecutable(executable: string): string {
  return basename(executable).includes('.') ? executable : `${executable}.exe`
}

/**
 * Launch a file in the user's external editor.
 *
 * For GUI editors (code, subl, etc.): spawns detached — the editor opens
 * in a separate window and Claude Code stays interactive.
 *
 * For terminal editors (vim, nvim, nano, etc.): blocks via Ink's alt-screen
 * handoff until the editor exits. This is the same dance as editFileInEditor()
 * in promptEditor.ts, minus the read-back.
 *
 * Returns true if the editor was launched, false if no editor is available.
 */
export function openFileInExternalEditor(
  filePath: string,
  line?: number,
): boolean {
  const editor = getExternalEditor()
  if (!editor) return false

  // Spawn the user's actual binary (preserves code-insiders, abs paths, etc.).
  // resolveEditorTarget strips shell launchers so multi-word defaults like
  // 'start /wait notepad' or 'code --wait' resolve to the editor itself.
  const { executable: base, args: editorArgs } = resolveEditorTarget(editor)
  const guiFamily = classifyGuiEditor(editor)

  if (guiFamily) {
    const gotoArgv = guiGotoArgv(guiFamily, filePath, line)
    const detachedOpts: SpawnOptions = { detached: true, stdio: 'ignore' }
    let child
    if (process.platform === 'win32') {
      if (guiFamily === 'notepad') {
        // Spawn notepad.exe directly instead of going through `start /wait`,
        // which adds a cmd.exe middleman for no benefit when launching detached.
        child = spawn(
          windowsEditorExecutable(base),
          [...editorArgs, ...gotoArgv],
          detachedOpts,
        )
      } else {
        // shell: true on win32 so code.cmd / cursor.cmd / windsurf.cmd resolve —
        // CreateProcess can't execute .cmd/.bat directly. Assemble quoted command
        // string; cmd.exe doesn't expand $() or backticks inside double quotes.
        // Quote each arg so paths with spaces survive the shell join.
        const gotoStr = gotoArgv.map(a => `"${a}"`).join(' ')
        child = spawn(`${editor} ${gotoStr}`, { ...detachedOpts, shell: true })
      }
    } else {
      // POSIX: argv array with no shell — injection-safe. shell: true would
      // expand $() / backticks inside double quotes, and filePath is
      // filesystem-sourced (possible RCE from a malicious repo filename).
      child = spawn(base, [...editorArgs, ...gotoArgv], detachedOpts)
    }
    // spawn() emits ENOENT asynchronously. ENOENT on $VISUAL/$EDITOR is a
    // user-config error, not an internal bug — don't pollute error telemetry.
    child.on('error', e =>
      logForDebugging(`editor spawn failed: ${e}`, { level: 'error' }),
    )
    child.unref()
    return true
  }

  // Terminal editor — needs alt-screen handoff since it takes over the
  // terminal. Blocks until the editor exits.
  const inkInstance = instances.get(process.stdout)
  if (!inkInstance) return false
  // Only prepend +N for editors known to support it — notepad treats +42 as a
  // filename to open. Test basename so /home/vim/bin/kak doesn't match 'vim'
  // via the directory segment.
  const useGotoLine = line && PLUS_N_EDITORS.test(basename(base))
  inkInstance.enterAlternateScreen()
  try {
    const syncOpts: SpawnSyncOptions = { stdio: 'inherit' }
    let result
    if (process.platform === 'win32') {
      // On Windows use shell: true so cmd.exe builtins like `start` resolve.
      // shell: true joins args unquoted, so assemble the command string with
      // explicit quoting ourselves (matching promptEditor.ts:74). spawnSync
      // returns errors in .error rather than throwing.
      const lineArg = useGotoLine ? `+${line} ` : ''
      result = spawnSync(`${editor} ${lineArg}"${filePath}"`, {
        ...syncOpts,
        shell: true,
      })
    } else {
      // POSIX: spawn directly (no shell), argv array is quote-safe.
      const args = [
        ...editorArgs,
        ...(useGotoLine ? [`+${line}`, filePath] : [filePath]),
      ]
      result = spawnSync(base, args, syncOpts)
    }
    if (result.error) {
      logForDebugging(`editor spawn failed: ${result.error}`, {
        level: 'error',
      })
      return false
    }
    return true
  } finally {
    inkInstance.exitAlternateScreen()
  }
}

export const getExternalEditor = memoize((): string | undefined => {
  // Prioritize environment variables
  if (process.env.VISUAL?.trim()) {
    return process.env.VISUAL.trim()
  }

  if (process.env.EDITOR?.trim()) {
    return process.env.EDITOR.trim()
  }

  // `isCommandAvailable` breaks the claude process' stdin on Windows
  // as a bandaid, we skip it
  if (process.platform === 'win32') {
    return 'start /wait notepad'
  }

  // Search for available editors in order of preference
  const editors = ['code', 'vi', 'nano']
  return editors.find(command => isCommandAvailable(command))
})
