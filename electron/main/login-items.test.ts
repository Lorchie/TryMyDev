import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ownedEntries, parseRunEntries } from './login-items'

const OUTPUT = [
  '',
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
  '    OneDrive    REG_SZ    "C:\\Users\\Jo\\AppData\\Local\\Microsoft\\OneDrive\\OneDrive.exe" /background',
  '    electron    REG_SZ    "C:\\Users\\Jo\\.tmd\\6992\\b\\develop-2a0e88ac\\node_modules\\electron\\dist\\electron.exe"',
  '    My App    REG_EXPAND_SZ    C:\\Users\\Jo\\AppData\\Local\\TryMyDev\\store\\x\\app.exe --hidden',
  '    Other    REG_SZ    C:\\Users\\Jo\\.tmdx\\app.exe',
  ''
].join('\r\n')

test('reads every value of the Run key, names with spaces included', () => {
  assert.deepEqual(
    parseRunEntries(OUTPUT).map((e) => e.name),
    ['OneDrive', 'electron', 'My App', 'Other']
  )
})

test('only entries starting a program inside TryMyDev folders are owned', () => {
  const owned = ownedEntries(parseRunEntries(OUTPUT), ['C:/Users/Jo/.tmd/', 'c:\\users\\jo\\appdata\\local\\trymydev'])
  assert.deepEqual(owned.map((e) => e.name), ['electron', 'My App'])
})

test('a folder merely named in the arguments does not make an entry owned', () => {
  const entries = [{ name: 'Tool', command: '"C:\\Tools\\tool.exe" --dir C:\\Users\\Jo\\.tmd\\6992' }]
  assert.deepEqual(ownedEntries(entries, ['C:\\Users\\Jo\\.tmd']), [])
})
