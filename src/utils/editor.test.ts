import { expect, test } from 'bun:test'
import {
  classifyGuiEditor,
  resolveEditorCommand,
  resolveEditorTarget,
  windowsEditorExecutable,
} from './editor.js'

test('GUI editors that open in a separate window get wait flags', () => {
  expect(classifyGuiEditor('code')).toBe('code')
  expect(resolveEditorCommand('code')).toBe('code -w')
  expect(resolveEditorCommand('subl')).toBe('subl --wait')
  expect(resolveEditorCommand('cursor')).toBe('cursor --wait')
  expect(resolveEditorCommand('/Applications/Cursor.app/Contents/Resources/app/bin/cursor')).toBe(
    '/Applications/Cursor.app/Contents/Resources/app/bin/cursor --wait',
  )
  expect(resolveEditorCommand('code --new-window')).toBe('code --new-window -w')
  expect(
    resolveEditorCommand('"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"'),
  ).toBe(
    '"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" -w',
  )
})

test('macOS open launches wait until the app closes', () => {
  if (process.platform !== 'darwin') return
  expect(classifyGuiEditor('open -a TextEdit')).toBe('open')
  expect(resolveEditorCommand('open -a TextEdit')).toBe('open -a TextEdit -W')
  expect(resolveEditorCommand('open -W -a TextEdit')).toBe('open -W -a TextEdit')
})

test('wait flags are not duplicated and terminal editors are unchanged', () => {
  expect(resolveEditorCommand('code -w')).toBe('code -w')
  expect(resolveEditorCommand('subl --wait')).toBe('subl --wait')
  expect(resolveEditorCommand('nvim')).toBe('nvim')
  expect(resolveEditorCommand('nano')).toBe('nano')
})

test('shell launchers are skipped when classifying and resolving editors', () => {
  expect(classifyGuiEditor('start /wait notepad')).toBe('notepad')
  expect(classifyGuiEditor('start "" notepad')).toBe('notepad')
  expect(classifyGuiEditor('cmd /c code')).toBe('code')
  expect(classifyGuiEditor('cmd.exe /c /wait cursor --new-window')).toBe('cursor')
  expect(classifyGuiEditor('/usr/bin/nvim')).toBeUndefined()
  expect(resolveEditorTarget('start /wait notepad')).toEqual({
    executable: 'notepad',
    args: [],
  })
  expect(resolveEditorTarget('cmd /c code --new-window')).toEqual({
    executable: 'code',
    args: ['--new-window'],
  })
  expect(resolveEditorTarget('/usr/bin/nvim')).toEqual({
    executable: '/usr/bin/nvim',
    args: [],
  })
  expect(resolveEditorTarget('"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"')).toEqual({
    executable: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
    args: [],
  })
})

test('Windows notepad gets a wait launcher and .exe resolution', () => {
  expect(windowsEditorExecutable('notepad')).toBe('notepad.exe')
  if (process.platform === 'win32') {
    expect(resolveEditorCommand('notepad')).toBe('start "" /wait notepad')
    expect(resolveEditorCommand('start /wait notepad')).toBe('start /wait notepad')
  }
})
