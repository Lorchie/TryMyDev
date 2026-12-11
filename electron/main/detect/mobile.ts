/** Flutter, Android and Expo projects. */
import { existsSync } from 'fs'
import { join } from 'path'
import type { Manifest } from '../types'
import { depsOf, readText, readPackage } from './files'
import { NPM_INSTALL, npmOnly } from './package-manager'

const hasGradle = (dir: string): boolean =>
  existsSync(join(dir, 'gradlew')) && ['settings.gradle', 'settings.gradle.kts'].some((f) => existsSync(join(dir, f)))

/**
 * Mobile projects, the shapes most of them take: Flutter; an Android project built with its
 * Gradle wrapper; React Native, Expo or Capacitor with their `android` folder; and an Expo
 * project without one, which runs in Expo Go — the only way onto an iPhone from Windows.
 */
export function mobileProject(checkout: string, fallbackName: string): Manifest | undefined {
  const pubspec = readText(checkout, 'pubspec.yaml')
  if (pubspec !== undefined && /^[ \t]*flutter[ \t]*:/m.test(pubspec)) {
    return {
      name: pubspec.match(/^name\s*:\s*([\w-]+)/m)?.[1] ?? fallbackName,
      install: [{ run: 'flutter pub get' }],
      build: [{ run: 'flutter build apk --debug' }],
      start: { mode: 'android', apk: 'build/app/outputs/flutter-apk/app-debug.apk' },
      source: 'detected'
    }
  }

  const pkg = readPackage(checkout)
  if (!pkg && hasGradle(checkout)) {
    const settings = readText(checkout, 'settings.gradle.kts') ?? readText(checkout, 'settings.gradle') ?? ''
    return {
      name: settings.match(/rootProject\.name\s*=\s*["']([^"']+)["']/)?.[1] ?? fallbackName,
      build: [{ run: 'gradlew assembleDebug' }],
      start: { mode: 'android' },
      source: 'detected'
    }
  }
  if (!pkg) return undefined

  const deps = depsOf(pkg)
  if (!deps['@capacitor/android'] && !deps['react-native'] && !deps.expo) return undefined
  // An Electron application with a mobile build beside it (Chatbox, Capacitor): the desktop one is meant.
  if (deps.electron) return undefined
  npmOnly(checkout, pkg)
  const android = join(checkout, 'android')
  const name = pkg.name ?? fallbackName
  const node = { runtime: { node: pkg.engines?.node }, cacheKeys: { node: ['package-lock.json'] } }
  if (deps['@capacitor/android'] && hasGradle(android)) {
    return {
      name,
      ...node,
      install: [NPM_INSTALL],
      build: [
        ...(pkg.scripts?.build ? [{ run: 'npm run build' }] : []),
        { run: 'npx cap sync android' },
        { run: 'gradlew assembleDebug', cwd: 'android' }
      ],
      start: { mode: 'android', apk: 'android/app/build/outputs/apk/debug' },
      source: 'detected'
    }
  }
  if (deps['react-native'] && hasGradle(android)) {
    // A release build carries its JavaScript; React Native's template signs it with the debug key.
    return {
      name,
      ...node,
      install: [NPM_INSTALL],
      build: [{ run: 'gradlew assembleRelease', cwd: 'android' }],
      start: { mode: 'android', apk: 'android/app/build/outputs/apk/release' },
      source: 'detected'
    }
  }
  if (deps.expo) {
    return {
      name,
      ...node,
      install: [NPM_INSTALL],
      start: { mode: 'expo', run: 'npx expo start --port {port}', port: 8081 },
      source: 'detected'
    }
  }
  return undefined
}
