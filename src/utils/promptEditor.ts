import { spawn } from 'child_process'
import {
  expandPastedTextRefs,
  formatPastedTextRef,
  getPastedTextRefNumLines,
} from '../history.js'
import instances from '../ink/instances.js'
import type { Message } from '../types/message.js'
import type { PastedContent } from './config.js'
import {
  classifyGuiEditor,
  getExternalEditor,
  resolveEditorCommand,
  resolveEditorTarget,
  tokenizeEditorCommand,
  windowsEditorExecutable,
} from './editor.js'
import { execSync_DEPRECATED } from './execSyncWrapper.js'
import { getFsImplementation } from './fsOperations.js'
import { toIDEDisplayName } from './ide.js'
import { getAssistantMessageText } from './messages.js'
import { writeFileSync_DEPRECATED } from './slowOperations.js'
import { generateTempFilePath } from './tempfile.js'

function isGuiEditor(editor: string): boolean {
  return classifyGuiEditor(editor) !== undefined
}

export type EditorResult = {
  content: string | null
  error?: string
}

type EditorProcessResult = {
  status: number | null
  signal: string | null
  error?: Error
}

type EditorLaunch = {
  command: string
  args: string[]
  shell: boolean
}

function buildGuiEditorLaunch(editor: string, filePath: string): EditorLaunch {
  if (process.platform === 'win32') {
    if (classifyGuiEditor(editor) === 'notepad') {
      // Spawn notepad.exe directly: going through `cmd /c start /wait notepad`
      // adds a middleman whose wait/handle semantics aren't reliable on
      // Windows 11's packaged Notepad and can hang the session.
      const { executable, args } = resolveEditorTarget(editor)
      return {
        command: windowsEditorExecutable(executable),
        args: [...args, filePath],
        shell: false,
      }
    }
    // code.cmd / cursor.cmd and friends need cmd.exe; the wait flag makes the
    // shell block until the editor window closes.
    return {
      command: `${resolveEditorCommand(editor)} "${filePath}"`,
      args: [],
      shell: true,
    }
  }
  const [command = editor, ...args] = tokenizeEditorCommand(
    resolveEditorCommand(editor),
  )
  return { command, args: [...args, filePath], shell: false }
}

function runEditorProcess(launch: EditorLaunch): Promise<EditorProcessResult> {
  return new Promise(resolve => {
    let settled = false
    const finish = (result: EditorProcessResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let child
    try {
      child = spawn(launch.command, launch.args, {
        stdio: 'inherit',
        shell: launch.shell,
      })
    } catch (error) {
      finish({ status: null, signal: null, error: error as Error })
      return
    }
    child.once('error', error =>
      finish({ status: null, signal: null, error }),
    )
    child.once('exit', (status, signal) => finish({ status, signal }))
  })
}

// async: GUI editors are awaited via their process exit event so the event
// loop stays responsive and Ink can always be resumed afterwards.
export async function editFileInEditor(filePath: string): Promise<EditorResult> {
  const fs = getFsImplementation()
  const inkInstance = instances.get(process.stdout)
  if (!inkInstance) {
    throw new Error('Ink instance not found - cannot pause rendering')
  }

  const editor = getExternalEditor()
  if (!editor) {
    return { content: null }
  }

  try {
    fs.statSync(filePath)
  } catch {
    return { content: null }
  }

  const useAlternateScreen = !isGuiEditor(editor)

  if (useAlternateScreen) {
    // Terminal editors (vi, nano, etc.) take over the terminal. Delegate to
    // Ink's alt-screen-aware handoff so fullscreen mode (where <AlternateScreen>
    // already entered alt screen) doesn't get knocked back to the main buffer
    // by a hardcoded ?1049l. enterAlternateScreen() internally calls pause()
    // and suspendStdin(); exitAlternateScreen() undoes both and resets frame
    // state so the next render writes from scratch.
    inkInstance.enterAlternateScreen()
  } else {
    // GUI editors (code, subl, etc.) open in a separate window — just pause
    // Ink and release stdin while they're open.
    inkInstance.pause()
    inkInstance.suspendStdin()
  }

  const restoreInk = (): void => {
    if (useAlternateScreen) {
      try {
        inkInstance.exitAlternateScreen()
        return
      } catch {
        try {
          inkInstance.resumeStdin()
        } catch {
          // Resume below regardless so Ink never stays paused.
        }
      }
    } else {
      try {
        inkInstance.resumeStdin()
      } catch {
        // Resume below regardless so Ink never stays paused.
      }
    }
    inkInstance.resume()
  }

  try {
    let result: EditorProcessResult
    if (useAlternateScreen) {
      const editorCommand = resolveEditorCommand(editor)
      try {
        execSync_DEPRECATED(`${editorCommand} "${filePath}"`, {
          stdio: 'inherit',
        })
        result = { status: 0, signal: null }
      } catch (err) {
        result = { status: null, signal: null }
        if (
          typeof err === 'object' &&
          err !== null &&
          'status' in err &&
          typeof (err as { status: unknown }).status === 'number'
        ) {
          result.status = (err as { status: number }).status
        } else {
          result.error = err instanceof Error ? err : new Error(String(err))
        }
      }
    } else {
      result = await runEditorProcess(buildGuiEditorLaunch(editor, filePath))
    }

    if (result.error) {
      const editorName = toIDEDisplayName(editor)
      return {
        content: null,
        error: `Couldn't open ${editorName} — ${result.error.message}`,
      }
    }
    if (result.signal) {
      const editorName = toIDEDisplayName(editor)
      return {
        content: null,
        error: `${editorName} closed unexpectedly (${result.signal})`,
      }
    }
    if (result.status !== null && result.status !== 0) {
      const editorName = toIDEDisplayName(editor)
      return {
        content: null,
        error: `${editorName} exited with code ${result.status}`,
      }
    }

    // Read the edited content
    const editedContent = fs.readFileSync(filePath, { encoding: 'utf-8' })
    return { content: editedContent }
  } catch {
    return { content: null }
  } finally {
    restoreInk()
  }
}

/**
 * Re-collapse expanded pasted text by finding content that matches
 * pastedContents and replacing it with references.
 */
function recollapsePastedContent(
  editedPrompt: string,
  originalPrompt: string,
  pastedContents: Record<number, PastedContent>,
): string {
  let collapsed = editedPrompt

  // Find pasted content in the edited text and re-collapse it
  for (const [id, content] of Object.entries(pastedContents)) {
    if (content.type === 'text') {
      const pasteId = parseInt(id)
      const contentStr = content.content

      // Check if this exact content exists in the edited prompt
      const contentIndex = collapsed.indexOf(contentStr)
      if (contentIndex !== -1) {
        // Replace with reference
        const numLines = getPastedTextRefNumLines(contentStr)
        const ref = formatPastedTextRef(pasteId, numLines)
        collapsed =
          collapsed.slice(0, contentIndex) +
          ref +
          collapsed.slice(contentIndex + contentStr.length)
      }
    }
  }

  return collapsed
}

const CONTEXT_MAX_LINES = 50
const CONTEXT_MAX_MESSAGES = 8
const CONTEXT_MAX_BYTES = 65536
const REPLY_MARKER =
  '# ─── Write your reply below this line ──────────────────────────'

/**
 * Claude's text since the last human prompt (2.1.311 externalEditorContext):
 * up to 8 assistant messages and 64 KB, oldest first.
 */
export function getLastResponseText(messages: Message[]): string | undefined {
  const texts: string[] = []
  let bytes = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.type === 'assistant') {
      const text = getAssistantMessageText(message)?.trim()
      if (!text) continue
      const size = Buffer.byteLength(text, 'utf8')
      if (
        texts.length >= CONTEXT_MAX_MESSAGES ||
        (texts.length > 0 && bytes + size > CONTEXT_MAX_BYTES)
      ) {
        break
      }
      texts.push(text)
      bytes += size
    } else if (message.type === 'user') {
      const content = message.message.content
      if (
        typeof content !== 'string' &&
        content.some(block => block.type === 'tool_result')
      ) {
        continue
      }
      if (message.isMeta) continue
      break
    }
  }
  return texts.length > 0 ? texts.reverse().join('\n\n') : undefined
}

function formatContextHeader(context: string): string {
  let lines = context.split('\n')
  if (lines.length > CONTEXT_MAX_LINES) {
    lines = lines.slice(-CONTEXT_MAX_LINES)
    lines.unshift('… (earlier output truncated)')
  }
  return (
    "# ─── Claude's last response (for reference; removed on save) ───\n" +
    `${lines.map(line => (line ? `# ${line}` : '#')).join('\n')}\n` +
    `${REPLY_MARKER}\n\n`
  )
}

function stripContextHeader(content: string, header: string): string {
  const exactIndex = content.indexOf(header)
  if (exactIndex !== -1) {
    return (
      content.slice(0, exactIndex) + content.slice(exactIndex + header.length)
    )
  }

  const headerLines = header.split('\n')
  while (headerLines.length > 0 && headerLines[headerLines.length - 1] === '') {
    headerLines.pop()
  }
  const contentLines = content.split('\n')
  const markerIndex = contentLines.findIndex(
    line => line.replace(/\r$/, '') === REPLY_MARKER,
  )
  if (markerIndex === -1) return content

  const headerBeforeMarker = headerLines.length - 1
  let matched = 0
  while (matched < headerBeforeMarker) {
    const contentLine = contentLines[markerIndex - 1 - matched]
    const headerLine = headerLines[headerBeforeMarker - 1 - matched]
    if (
      contentLine === undefined ||
      contentLine.replace(/\r$/, '') !== headerLine
    ) {
      break
    }
    matched++
  }

  const before = contentLines.slice(0, markerIndex - matched)
  const after = contentLines.slice(markerIndex + 1)
  let skippedBlankLines = 0
  while (after[0] === '' && skippedBlankLines < 2) {
    after.shift()
    skippedBlankLines++
  }
  return [...before, ...after].join('\n')
}

// async: delegates to the async editor handoff and reads the file back after
// the editor process exits.
export async function editPromptInEditor(
  currentPrompt: string,
  pastedContents?: Record<number, PastedContent>,
  context?: string,
): Promise<EditorResult> {
  const fs = getFsImplementation()
  const tempFile = generateTempFilePath()

  try {
    // Expand any pasted text references before editing
    const expandedPrompt = pastedContents
      ? expandPastedTextRefs(currentPrompt, pastedContents)
      : currentPrompt

    // Write expanded prompt to temp file
    const header = context ? formatContextHeader(context) : ''
    writeFileSync_DEPRECATED(tempFile, header + expandedPrompt, {
      encoding: 'utf-8',
      flush: true,
    })

    // Delegate to editFileInEditor
    const result = await editFileInEditor(tempFile)

    if (result.content === null) {
      return result
    }

    // Trim a single trailing newline if present (common editor behavior)
    let finalContent = context
      ? stripContextHeader(result.content, header)
      : result.content
    if (finalContent.endsWith('\n') && !finalContent.endsWith('\n\n')) {
      finalContent = finalContent.slice(0, -1)
    }

    // Re-collapse pasted content if it wasn't edited
    if (pastedContents) {
      finalContent = recollapsePastedContent(
        finalContent,
        currentPrompt,
        pastedContents,
      )
    }

    return { content: finalContent }
  } finally {
    // Clean up temp file
    try {
      fs.unlinkSync(tempFile)
    } catch {
      // Ignore cleanup errors
    }
  }
}
