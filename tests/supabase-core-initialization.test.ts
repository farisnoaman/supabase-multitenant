import { access, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, execFile: execFileMock }
})

import { initializeSupabaseCore } from '@/lib/project'

let dataPath: string

beforeEach(async () => {
  dataPath = await mkdtemp(path.join(os.tmpdir(), 'smt-core-init-'))
  vi.stubEnv('SUPABASE_MULTITENANT_MODE', 'production')
  vi.stubEnv('DATA_PATH', dataPath)
  vi.stubEnv('SUPABASE_CORE_REPO_URL', 'https://example.invalid/supabase.git')
  execFileMock.mockReset()
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dataPath, { recursive: true, force: true })
})

describe('initializeSupabaseCore', () => {
  it('clones when the mounted core directory exists without its Docker template', async () => {
    await mkdir(path.join(dataPath, 'core'))
    const repoUrl = 'https://example.invalid/repo.git; touch sentinel'
    vi.stubEnv('SUPABASE_CORE_REPO_URL', repoUrl)
    execFileMock.mockImplementation((_command: string, args: string[], callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const checkoutDir = args.at(-1)!
      const composeFile = path.join(checkoutDir, 'docker', 'docker-compose.yml')
      void mkdir(path.dirname(composeFile), { recursive: true })
        .then(() => writeFile(composeFile, 'services: {}'))
        .then(
          () => callback(null, '', ''),
          (error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), '', '')
        )
    })

    const result = await initializeSupabaseCore()

    expect(result).toEqual({ success: true })
    expect(execFileMock).toHaveBeenCalledTimes(1)
    const [command, args] = execFileMock.mock.calls[0]
    expect(command).toBe('git')
    expect(args).toEqual([
      'clone',
      '--depth',
      '1',
      '--',
      repoUrl,
      expect.stringContaining(path.join(dataPath, '.supabase-core-')),
    ])
    await expect(access(path.join(dataPath, 'core', 'docker', 'docker-compose.yml'))).resolves.toBeUndefined()
  })

  it('creates a missing data directory before cloning the template', async () => {
    const nestedDataPath = path.join(dataPath, 'not-created', 'data')
    vi.stubEnv('DATA_PATH', nestedDataPath)
    execFileMock.mockImplementation((_command: string, args: string[], callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const composeFile = path.join(args.at(-1)!, 'docker', 'docker-compose.yml')
      void mkdir(path.dirname(composeFile), { recursive: true })
        .then(() => writeFile(composeFile, 'services: {}'))
        .then(() => callback(null, '', ''))
    })

    await expect(initializeSupabaseCore()).resolves.toEqual({ success: true })
    await expect(access(path.join(nestedDataPath, 'core', 'docker', 'docker-compose.yml'))).resolves.toBeUndefined()
  })

  it('does not clone when the Docker template is already present', async () => {
    const composeFile = path.join(dataPath, 'core', 'docker', 'docker-compose.yml')
    await mkdir(path.dirname(composeFile), { recursive: true })
    await writeFile(composeFile, 'services: {}')

    const result = await initializeSupabaseCore()

    expect(result).toEqual({ success: true })
    expect(execFileMock).not.toHaveBeenCalled()
  })

  it('cleans up a failed clone so a later initialization can retry', async () => {
    await mkdir(path.join(dataPath, 'core'))
    execFileMock
      .mockImplementationOnce((_command: string, args: string[], callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        void mkdir(path.join(args.at(-1)!, 'partial'), { recursive: true })
          .then(() => callback(new Error('temporary network failure'), '', ''))
      })
      .mockImplementationOnce((_command: string, args: string[], callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        const composeFile = path.join(args.at(-1)!, 'docker', 'docker-compose.yml')
        void mkdir(path.dirname(composeFile), { recursive: true })
          .then(() => writeFile(composeFile, 'services: {}'))
          .then(() => callback(null, '', ''))
      })

    await expect(initializeSupabaseCore()).resolves.toMatchObject({ success: false })
    await expect(readdir(dataPath)).resolves.toEqual(['core', 'projects'])
    await expect(initializeSupabaseCore()).resolves.toEqual({ success: true })
    expect(execFileMock).toHaveBeenCalledTimes(2)
  })

  it('does not overwrite a non-empty core directory without the template', async () => {
    await mkdir(path.join(dataPath, 'core', 'other-data'), { recursive: true })

    const result = await initializeSupabaseCore()

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('has no Docker template') })
    expect(execFileMock).not.toHaveBeenCalled()
  })
})
