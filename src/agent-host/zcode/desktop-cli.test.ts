import { describe, expect, it, vi } from 'vitest'
import { ZCODE } from '../agents/zcode'
import { detectAgent, type DetectContext } from '../catalog'
import { formatCommandForShell } from '../quote'
import {
  resolveZCodeDesktopCli,
  zcodeDesktopKeyringImportArg,
  type ZCodeDesktopFiles,
} from './desktop-cli'

function fakeFiles(existing: readonly string[]): ZCodeDesktopFiles {
  const set = new Set(existing)
  return {
    isFile: async (file) => set.has(file),
    realpath: async (file) => file,
    readText: async () => '',
  }
}

function decodeImportArg(arg: string): string {
  const prefix = '--import=data:text/javascript;base64,'
  expect(arg.startsWith(prefix)).toBe(true)
  return Buffer.from(arg.slice(prefix.length), 'base64').toString('utf8')
}

describe('ZCode Desktop CLI keyring import hook', () => {
  it('emits an --import keyring fallback hook for macOS ZCode.app with app.asar', async () => {
    const script = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'
    const helper =
      '/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper'
    const builtin = '/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json'
    const asar = '/Applications/ZCode.app/Contents/Resources/app.asar'

    const resolved = await resolveZCodeDesktopCli(
      script,
      'darwin',
      fakeFiles([script, helper, builtin, asar]),
      '/usr/local/bin/node',
      { HOME: '/Users/alice' },
    )

    expect(resolved).not.toBeNull()
    expect(resolved?.runner).toBe(helper)
    expect(resolved?.env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      NODE_NO_WARNINGS: '1',
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/Users/alice/.zcode/v2/provider_config.json',
    })
    expect(resolved?.runnerArgs).toHaveLength(1)

    const source = decodeImportArg(resolved!.runnerArgs![0]!)
    expect(source).toContain('registerHooks')
    expect(source).toContain('"@napi-rs/keyring"')
    expect(source).toContain(
      JSON.stringify(
        '/Applications/ZCode.app/Contents/Resources/app.asar/node_modules/@napi-rs/keyring/index.js',
      ),
    )
  })

  it('encodes Windows app.asar keyring paths safely and quotes cleanly for all shells', async () => {
    const script =
      'C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs'
    const exe = 'C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\ZCode\\ZCode.exe'
    const asar = 'C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\ZCode\\resources\\app.asar'

    const resolved = await resolveZCodeDesktopCli(
      script,
      'win32',
      fakeFiles([script, exe, asar]),
      null,
      { USERPROFILE: 'C:\\Users\\Alice Smith' },
    )

    expect(resolved?.runner).toBe(exe)
    expect(resolved?.runnerArgs).toHaveLength(1)
    const arg = resolved!.runnerArgs![0]!
    const source = decodeImportArg(arg)
    expect(source).toContain(
      JSON.stringify(
        'C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\ZCode\\resources\\app.asar\\node_modules\\@napi-rs\\keyring\\index.js',
      ),
    )

    const line = { command: exe, args: [arg, script, 'login', 'bigmodel'] }
    expect(formatCommandForShell(line, 'posix')).toContain(`'${arg}'`)
    expect(formatCommandForShell(line, 'powershell')).toContain(`'${arg}'`)
    expect(formatCommandForShell(line, 'cmd')).toContain(`"${arg}"`)
  })

  it('skips app.asar hook when falling back to plain Node.js, but uses unpacked keyring when present', async () => {
    const script = '/opt/ZCode/resources/glm/zcode.cjs'
    const asar = '/opt/ZCode/resources/app.asar'
    const unpacked = '/opt/ZCode/resources/app/node_modules/@napi-rs/keyring/index.js'

    const asarOnly = await resolveZCodeDesktopCli(
      script,
      'linux',
      fakeFiles([script, asar]),
      '/usr/bin/node',
      { HOME: '/home/alice' },
    )
    expect(asarOnly?.runner).toBe('/usr/bin/node')
    expect(asarOnly?.runnerArgs).toBeUndefined()

    const unpackedOnly = await resolveZCodeDesktopCli(
      script,
      'linux',
      fakeFiles([script, unpacked]),
      '/usr/bin/node',
      { HOME: '/home/alice' },
    )
    expect(unpackedOnly?.runner).toBe('/usr/bin/node')
    expect(unpackedOnly?.runnerArgs).toEqual([zcodeDesktopKeyringImportArg(unpacked)])
  })

  it('threads runnerArgs before zcode.cjs in detectAgent spec, display, and probeCli (auto and override)', async () => {
    const script = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'
    const helper =
      '/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper'
    const builtin = '/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json'
    const asar = '/Applications/ZCode.app/Contents/Resources/app.asar'
    const expectedHook = zcodeDesktopKeyringImportArg(
      '/Applications/ZCode.app/Contents/Resources/app.asar/node_modules/@napi-rs/keyring/index.js',
    )

    const files = fakeFiles([script, helper, builtin, asar])
    const probeCli = vi.fn(async () => ({ version: '0.18.0' }))
    const baseCtx: DetectContext = {
      platform: 'darwin',
      env: { PATH: '', HOME: '/Users/alice' },
      binaryOverride: null,
      versions: null,
      node: { nodePath: null, nodeVersion: null, npmPath: null },
      nodeRuntime: { command: '/usr/local/bin/node', env: {} },
      adaptersDir: '/tmp/adapters',
      isExecutable: async (file) => file === helper,
      cliFiles: files,
      probeCli,
    }

    const autoDetected = await detectAgent(ZCODE, baseCtx)
    expect(autoDetected.state).toBe('available')
    if (autoDetected.state === 'available') {
      expect(autoDetected.spec?.command).toBe(helper)
      expect(autoDetected.spec?.args).toEqual([expectedHook, script])
      expect(autoDetected.spec?.display.args).toEqual([expectedHook, script])
    }
    expect(probeCli).toHaveBeenCalledWith(helper, expect.any(Object), [expectedHook, script])

    probeCli.mockClear()
    const overrideDetected = await detectAgent(ZCODE, {
      ...baseCtx,
      binaryOverride: script,
    })
    expect(overrideDetected.state).toBe('available')
    if (overrideDetected.state === 'available') {
      expect(overrideDetected.spec?.command).toBe(helper)
      expect(overrideDetected.spec?.args).toEqual([expectedHook, script])
      expect(overrideDetected.spec?.display.args).toEqual([expectedHook, script])
    }
    expect(probeCli).toHaveBeenCalledWith(helper, expect.any(Object), [expectedHook, script])
  })
})
