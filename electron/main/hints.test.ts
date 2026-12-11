import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { explain, hintFor, tidyTail } from './hints'

describe('hintFor', () => {
  it('explains a torch built without CUDA', () => {
    assert.match(hintFor('AssertionError: Torch not compiled with CUDA enabled') ?? '', /PyTorch index/)
  })

  it('names the missing Python or Node module', () => {
    assert.match(hintFor("ModuleNotFoundError: No module named 'yaml'") ?? '', /"yaml" is missing/)
    assert.match(hintFor("Error: Cannot find module 'vite'") ?? '', /"vite" is missing/)
  })

  it('recognises a taken port, native builds, long paths, a full disk, locked files and the network', () => {
    for (const [text, expected] of [
      ['Error: listen EADDRINUSE: address already in use 127.0.0.1:8188', /port is already taken/],
      ['gyp ERR! find VS', /build tools/],
      ['error: Unable to find a compatible Visual Studio installation.', /build tools/],
      ['fatal: not a git repository (or any of the parent directories): .git', /without their history/],
      ['error: Microsoft Visual C++ 14.0 or greater is required.', /Visual Studio Build Tools/],
      ["error: can't find Rust compiler", /rustup\.rs/],
      ['ENAMETOOLONG: name too long', /260 characters/],
      ['ENOSPC: no space left on device, write', /disk is full/],
      ['EBUSY: resource busy or locked, rmdir', /held by another program/],
      ['TypeError: fetch failed', /network/],
      ['api.github.com sent nothing for 60 s — the connection was dropped.', /network/],
      ['RuntimeError: No CUDA GPUs are available', /NVIDIA GPU or driver/],
      ['RuntimeError: CUDA error: no kernel image is available for execution on the device', /does not support this GPU/],
      ['npm error code SELF_SIGNED_CERT_IN_CHAIN self-signed certificate in certificate chain', /UV_SYSTEM_CERTS/],
      ['error: invalid peer certificate: UnknownIssuer', /certificate/],
      ['Error: spawn C:\\data\\store\\uv\\uv.exe EACCES', /company policy/],
      ["_pickle.UnpicklingError: invalid load key, 'v'.", /Git LFS/],
      ["Command failed (exit code 9009): cmake --build .", /not on this computer/]
    ] as const) {
      assert.match(hintFor(text) ?? '', expected, text)
    }
  })

  it('stays silent about failures it does not know', () => {
    assert.equal(hintFor('SyntaxError: Unexpected token'), undefined)
  })
})

describe('tidyTail', () => {
  it('cuts long lines and leaves the others alone', () => {
    const [first, second] = tidyTail(`short\n${'x'.repeat(1000)}`, 300).split('\n')
    assert.equal(first, 'short')
    assert.equal(second.length, 302)
    assert.ok(second.endsWith(' …'))
  })
})

describe('explain', () => {
  it('offers to install the compiler a native build needs', () => {
    const cpp = explain('install', 'error: Microsoft Visual C++ 14.0 or greater is required.')
    assert.equal(cpp.forDeveloper, false)
    assert.equal(cpp.fix, process.platform === 'linux' ? undefined : 'build-tools')
    assert.equal(explain('install', "error: can't find Rust compiler").fix, 'rust')
    assert.equal(explain('install', 'Error: listen EADDRINUSE').fix, undefined)
    // MSBuild in French, beside gyp's own error: the path is the cause, not the compiler.
    const deep = explain(
      'install',
      'error MSB4018: Le chemin Release\\obj\\x.tlog dépasse la limite maximale de chemin du système. Le nom du fichier qualifié complet doit contenir moins de 260 caractères.\ngyp ERR! build error'
    )
    assert.equal(deep.fix, process.platform === 'win32' ? 'long-paths' : undefined)
    assert.match(deep.hint ?? '', /Enable long paths/)
    const missing = explain(
      'install',
      'error MSB6003: Impossible d\'exécuter la tâche exécutable spécifiée "CL.exe". System.IO.DirectoryNotFoundException: Impossible de trouver une partie du chemin d\'accès\ngyp ERR! build error'
    )
    assert.equal(missing.fix, process.platform === 'win32' ? 'long-paths' : undefined)
    // cl.exe itself: no setting helps, so no button.
    const compiler = explain(
      'install',
      "x.cc(1,1): error C1083: Impossible d'ouvrir le fichier généré(e) par le compilateur : '' : Invalid argument\ngyp ERR! build error"
    )
    assert.equal(compiler.fix, undefined)
    assert.equal(compiler.forDeveloper, true)
    assert.match(compiler.hint ?? '', /whatever the Windows setting/)
  })

  it('sends what only the project can fix to the developer, in one sentence', () => {
    const missing = explain('install', "npm error ModuleNotFoundError: No module named 'yaml'")
    assert.equal(missing.forDeveloper, true)
    assert.match(missing.summary, /dependencies could not be installed[\s\S]*send this report to the developer/)
    assert.match(missing.hint ?? '', /"yaml" is missing/)

    const unknown = explain('running', 'Segmentation fault')
    assert.equal(unknown.forDeveloper, true)
    assert.match(unknown.summary, /stopped unexpectedly/)
    assert.equal(unknown.hint, undefined)
  })

  it('keeps on this computer what the tester can fix', () => {
    const full = explain('install', 'ENOSPC: no space left on device')
    assert.equal(full.forDeveloper, false)
    assert.match(full.summary, /Something on this computer/)
    assert.match(full.hint ?? '', /disk is full/)
    assert.match(explain('resolve', 'Not Found').summary, /Check the address/)
  })
})
