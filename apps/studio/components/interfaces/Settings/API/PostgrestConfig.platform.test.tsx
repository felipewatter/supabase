import { fireEvent, screen, waitFor } from '@testing-library/react'
import { mockAnimationsApi } from 'jsdom-testing-mocks'
import { HttpResponse } from 'msw'
import { describe, expect, test } from 'vitest'

import { PostgrestConfig } from './PostgrestConfig'
import { createMockAuthContext } from '@/tests/lib/auth-helpers'
import { customRender } from '@/tests/lib/custom-render'
import { addAPIMock, type APIErrorBody } from '@/tests/lib/msw'
import { createMockProfileContext } from '@/tests/lib/profile-helpers'
import { mockProjectGrantContext } from '@/tests/lib/project-grant-mocks'

mockAnimationsApi()

describe('Data API settings', () => {
  test.each(['schemas', 'default-privileges-state'])(
    'blocks edits when %s fails and restores saved settings on retry',
    async (failedQuery) => {
      mockProjectGrantContext({ ref: 'default' })
      addAPIMock({
        method: 'get',
        path: '/platform/projects/:ref/config/postgrest',
        response: {
          db_anon_role: 'anon',
          db_extra_search_path: 'public',
          db_schema: 'public',
          jwt_secret: 'unused',
          max_rows: 1000,
          role_claim_key: '.role',
        },
      })
      let unavailable = true
      addAPIMock({
        method: 'post',
        path: '/platform/pg-meta/:ref/query',
        response: ({ request }) => {
          const key = new URL(request.url).searchParams.get('key')
          if (unavailable && key === failedQuery) {
            return HttpResponse.json<APIErrorBody>({ message: 'Unavailable' }, { status: 503 })
          }
          if (key === 'schemas') {
            return HttpResponse.json<{ id: number; name: string }[]>([{ id: 1, name: 'public' }])
          }
          if (key === 'default-privileges-state') {
            return HttpResponse.json<{ grant_count: number }[]>([{ grant_count: 0 }])
          }
          return HttpResponse.json<never[]>([])
        },
      })

      customRender(<PostgrestConfig />, {
        authContext: createMockAuthContext(),
        profileContext: createMockProfileContext(),
      })

      expect(await screen.findByText('Failed to retrieve API settings')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Select schemas' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

      unavailable = false
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('button', { name: 'Select schemas' })).toBeEnabled()
      await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked())
      expect(screen.getByDisplayValue('1000')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    }
  )
})
