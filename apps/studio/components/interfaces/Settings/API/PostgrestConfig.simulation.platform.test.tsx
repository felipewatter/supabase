import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { mockAnimationsApi } from 'jsdom-testing-mocks'
import { HttpResponse } from 'msw'
import { toast } from 'sonner'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { PostgrestConfig } from './PostgrestConfig'
import type { ExposedFunctionsResponse } from '@/data/privileges/exposed-functions-infinite-query'
import type { ExposedTablesResponse } from '@/data/privileges/exposed-tables-infinite-query'
import { createMockAuthContext } from '@/tests/lib/auth-helpers'
import { customRender } from '@/tests/lib/custom-render'
import { addAPIMock, type APIErrorBody } from '@/tests/lib/msw'
import { createMockProfileContext } from '@/tests/lib/profile-helpers'
import { mockProjectGrantContext } from '@/tests/lib/project-grant-mocks'

mockAnimationsApi()


afterEach(() => {vi.restoreAllMocks()})
describe('Hosted settings simulation', () => {
  test.each(['automatic','null pool','zero pool','rejected','unchanged'])('schema only - %s',async (mode) => {
    const success = vi.spyOn(toast, 'success')
    const failure = vi.spyOn(toast, 'error')
    let saved = 'public'
    let reads = 0
    mockProjectGrantContext({ ref: 'default' })
      addAPIMock({
        method: 'get',
        path: '/platform/projects/:ref/config/postgrest',
        response: () => {reads++; return HttpResponse.json({
          ...(mode==='zero pool'?{db_pool:0}:mode==='null pool'?{db_pool:null}:{}),
          db_anon_role: 'anon',
          db_extra_search_path: 'public',
          db_schema: saved,
          jwt_secret: 'unused',
          max_rows: 1000,
          role_claim_key: '.role',
        })},
      })
      const writes: unknown[] = []
      addAPIMock({
        method: 'patch',
        path: '/platform/projects/:ref/config/postgrest',
        response: async ({ request }) => {
          const payload = await request.json() as {db_schema:string}
          writes.push(payload)
          if (mode === 'rejected') return HttpResponse.json<APIErrorBody>({message:'Rejected'}, {status:400})
          if (mode !== 'unchanged') saved = payload.db_schema
          return new HttpResponse(null, { status: 204 })
        },
      })
      const unavailable = false; const failedQuery = 'none'
      addAPIMock({
        method: 'post',
        path: '/platform/pg-meta/:ref/query',
        response: ({ request }) => {
          const key = new URL(request.url).searchParams.get('key')
          if (unavailable && key === failedQuery) {
            return HttpResponse.json<APIErrorBody>({ message: 'Unavailable' }, { status: 503 })
          }
          if (key === 'schemas') {
            return HttpResponse.json<{ id: number; name: string }[]>([
              { id: 1, name: 'public' },
              { id: 2, name: 'reports' },
            ])
          }
          if (key === 'default-privileges-state') {
            return HttpResponse.json<{ grant_count: number }[]>([{ grant_count: 0 }])
          }
          if (key?.startsWith('exposed-tables-')) {
            return HttpResponse.json<ExposedTablesResponse[]>([{ total_count: 0, tables: [] }])
          }
          if (key?.startsWith('exposed-functions-')) {
            return HttpResponse.json<ExposedFunctionsResponse[]>([
              { total_count: 0, functions: [] },
            ])
          }
          if (key === 'exposed-table-counts' || key === 'exposed-function-counts') {
            return HttpResponse.json<{ total_count: number; grants_count: number }[]>([
              { total_count: 0, grants_count: 0 },
            ])
          }
          if (key?.startsWith('update-')) writes.push(key)
          return HttpResponse.json<never[]>([])
        },
      })


    const mount = () => customRender(<PostgrestConfig />, {
        authContext: createMockAuthContext(),
        profileContext: createMockProfileContext(),
      })
    const first = mount()
    expect(await screen.findByRole('button', { name: 'Select schemas' })).toBeEnabled()
      await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked())
      expect(screen.getByDisplayValue('1000')).toBeInTheDocument()
      const save = screen.getByRole('button', { name: 'Save' })
      expect(save).toBeDisabled()
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'Select schemas' }))
      await user.click(await screen.findByRole('option', { name: 'reports' }))
      await user.keyboard('{Escape}')
      expect(save).toBeEnabled()
      await user.click(save)
      await waitFor(() =>
        expect(writes).toEqual([
          { db_schema: 'public,reports', db_extra_search_path: 'public', max_rows: 1000 },
        ])
      )

    if(mode==='rejected') {
      await waitFor(()=>expect(failure).toHaveBeenCalled())
      expect(success).not.toHaveBeenCalled()
    } else {
      await waitFor(()=>expect(success).toHaveBeenCalledWith('Successfully saved settings'))
      expect(failure).not.toHaveBeenCalled()
    }
    first.unmount()
    const readCount = reads
    mount()
    await waitFor(()=>expect(reads).toBeGreaterThan(readCount))
    const expected = ['rejected','unchanged'].includes(mode)?'1 of 2':'2 of 2'
    const picker = await screen.findByRole('button',{name:'Select schemas'})
    await waitFor(()=>expect(picker.textContent).toContain(expected))
    expect(writes).toHaveLength(1)
    console.log('Verified', mode, 'schema count', expected, 'success',success.mock.calls.length,'failure',failure.mock.calls.length)
  })
})
