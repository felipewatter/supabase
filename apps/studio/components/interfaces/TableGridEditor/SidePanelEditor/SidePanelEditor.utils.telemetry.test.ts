// @vitest-environment jsdom

import { FOREIGN_KEY_CASCADE_ACTION } from '@supabase/pg-meta'
import { HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ForeignKey } from './ForeignKeySelector/ForeignKeySelector.types'
import type { ColumnField } from './SidePanelEditor.types'
import { createColumn, duplicateTable, updateColumn, updateTable } from './SidePanelEditor.utils'
import type { ForeignKeyConstraint } from '@/data/database/foreign-key-constraints-query'
import { databaseKeys } from '@/data/database/keys'
import { getQueryClient } from '@/data/query-client'
import { tableEditorKeys } from '@/data/table-editor/keys'
import type { RetrieveTableResult } from '@/data/tables/table-retrieve-query'
import type { SafePostgresColumn } from '@/lib/postgres-types'
import { addAPIMock, type APIErrorBody } from '@/tests/lib/msw'

const projectRef = 'test-ref'
const connectionString = 'postgresql://localhost:5432/test'
const mockTrack = vi.fn()

const idColumn: SafePostgresColumn = {
  id: '10.1',
  table_id: 10,
  schema: 'public',
  table: 'users',
  name: 'id',
  ordinal_position: 1,
  data_type: 'bigint',
  format: 'int8',
  is_identity: true,
  identity_generation: 'BY DEFAULT',
  is_generated: false,
  is_nullable: false,
  is_updatable: true,
  is_unique: false,
  check: null,
  default_value: null,
  enums: [],
  comment: null,
}

const baseTable: RetrieveTableResult = {
  id: 10,
  name: 'users',
  schema: 'public',
  comment: null,
  rls_enabled: true,
  rls_forced: false,
  replica_identity: 'DEFAULT',
  bytes: 0,
  size: '0 bytes',
  live_rows_estimate: 0,
  dead_rows_estimate: 0,
  primary_keys: [{ table_id: 10, name: 'id', schema: 'public', table_name: 'users' }],
  relationships: [],
  columns: [idColumn],
}

const arrayColumn: SafePostgresColumn = {
  ...idColumn,
  id: '10.2',
  name: 'tags',
  data_type: 'ARRAY',
  format: '_text',
  is_identity: false,
  identity_generation: null,
}

const orgIdColumn: SafePostgresColumn = {
  ...idColumn,
  id: '10.3',
  name: 'org_id',
  is_identity: false,
  identity_generation: null,
}

const existingOrgFk: ForeignKeyConstraint = {
  id: 99,
  constraint_name: 'fk_users_org_id',
  source_id: 10,
  source_schema: 'public',
  source_table: 'users',
  source_columns: ['org_id'],
  target_id: 20,
  target_schema: 'public',
  target_table: 'organizations',
  target_columns: ['id'],
  deletion_action: FOREIGN_KEY_CASCADE_ACTION.NO_ACTION,
  update_action: FOREIGN_KEY_CASCADE_ACTION.NO_ACTION,
}

const activeOrgFk: ForeignKey = {
  id: 99,
  name: 'fk_users_org_id',
  schema: 'public',
  table: 'organizations',
  columns: [{ source: 'org_id', target: 'id' }],
  deletionAction: FOREIGN_KEY_CASCADE_ACTION.NO_ACTION,
  updateAction: FOREIGN_KEY_CASCADE_ACTION.NO_ACTION,
}

const removedOrgFk: ForeignKey = {
  ...activeOrgFk,
  toRemove: true,
}

const idField: ColumnField = {
  id: '10.1',
  name: 'id',
  table: 'users',
  schema: 'public',
  format: 'int8',
  check: null,
  comment: null,
  defaultValue: null,
  isNullable: false,
  isUnique: false,
  isArray: false,
  isIdentity: true,
  isPrimaryKey: true,
  isNewColumn: false,
  isEncrypted: false,
}

const newEmailField: ColumnField = {
  ...idField,
  id: 'new-col-uuid',
  name: 'email',
  format: 'text',
  isPrimaryKey: false,
  isIdentity: false,
  isNullable: true,
  isNewColumn: true,
}

/** Every util here runs its SQL through this endpoint; only the table retrieve needs a result. */
const mockPgMeta = ({
  failAddColumn = false,
  failPrimaryKey = false,
  failSequence = false,
  failRename = false,
  failForeignKey = false,
  table = baseTable,
  queries,
}: {
  failAddColumn?: boolean
  failPrimaryKey?: boolean
  failSequence?: boolean
  failRename?: boolean
  failForeignKey?: boolean
  table?: RetrieveTableResult
  queries?: string[]
} = {}) =>
  addAPIMock({
    method: 'post',
    path: '/platform/pg-meta/:ref/query',
    response: async ({ request }) => {
      const { query } = (await request.json()) as { query: string }
      queries?.push(query)
      if (failPrimaryKey && query.includes('ADD PRIMARY KEY')) {
        return HttpResponse.json<APIErrorBody>({ message: 'Duplicate key' }, { status: 400 })
      }
      if (failSequence && query.includes('setval(')) {
        return HttpResponse.json<APIErrorBody>(
          { message: 'Sequence update failed' },
          { status: 400 }
        )
      }
      if (failForeignKey && query.includes('ADD FOREIGN KEY')) {
        return HttpResponse.json<APIErrorBody>(
          { message: 'insert or update violates foreign key constraint' },
          { status: 400 }
        )
      }
      if (failRename && query.includes('RENAME COLUMN')) {
        return HttpResponse.json<APIErrorBody>(
          { message: 'column already exists' },
          { status: 400 }
        )
      }
      if (failAddColumn && query.includes('ADD COLUMN')) {
        return HttpResponse.json<APIErrorBody>(
          { message: 'column already exists' },
          { status: 400 }
        )
      }
      if (query.includes('with tables as')) {
        return HttpResponse.json<RetrieveTableResult[]>([table])
      }
      return HttpResponse.json<unknown[]>([])
    },
  })

function expectTransaction(queries: string[]) {
  const writes = queries.filter((query) =>
    /BEGIN;|ALTER TABLE|CREATE TABLE|INSERT INTO|setval\(/.test(query)
  )
  expect(writes).toHaveLength(1)
  const sql = writes[0]
  expect(sql.match(/BEGIN;|COMMIT;/g)).toEqual(['BEGIN;', 'COMMIT;'])
  expect(sql.trim()).toMatch(/^BEGIN;.*COMMIT;$/s)
  return sql
}

const updateTableArgs = {
  projectRef,
  connectionString,
  toastId: 'toast',
  table: baseTable,
  foreignKeyRelations: [],
  existingForeignKeyRelations: [],
  track: mockTrack,
}

describe('SidePanelEditor.utils telemetry', () => {
  beforeEach(() => {
    mockTrack.mockClear()
    // The client is shared across the file, so start each test with an empty cache
    getQueryClient().clear()
  })

  describe('createColumn', () => {
    it('submits the column and key replacement together even when the new key is rejected', async () => {
      const queries: string[] = []
      mockPgMeta({ queries, failPrimaryKey: true })
      const result = await createColumn({
        projectRef,
        connectionString,
        payload: {
          schema: 'public',
          table: 'users',
          name: 'code',
          type: { name: 'int8', isArray: false },
          isPrimaryKey: true,
        },
        selectedTable: baseTable,
        primaryKey: { id: 1, name: 'users_pkey', type: 'p' },
        track: mockTrack,
      })

      expect(result.error).toBeDefined()
      expect(mockTrack).not.toHaveBeenCalled()
      expect(expectTransaction(queries)).toMatch(
        /ADD COLUMN code.*DROP CONSTRAINT users_pkey;.*ADD PRIMARY KEY \(id, code\)/s
      )
    })

    it('scopes hasForeignKey to the column being created', async () => {
      mockPgMeta()

      await createColumn({
        projectRef,
        connectionString,
        payload: {
          schema: 'public',
          table: 'users',
          name: 'email',
          type: { name: 'text', isArray: false },
          isPrimaryKey: false,
        },
        selectedTable: baseTable,
        foreignKeyRelations: [activeOrgFk],
        skipSuccessMessage: true,
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenLastCalledWith(
        'table_column_created',
        { hasForeignKey: false, isArray: false },
        { project: projectRef }
      )

      await createColumn({
        projectRef,
        connectionString,
        payload: {
          schema: 'public',
          table: 'users',
          name: 'org_id',
          type: { name: 'int8', isArray: false },
          isPrimaryKey: false,
        },
        selectedTable: baseTable,
        foreignKeyRelations: [activeOrgFk],
        skipSuccessMessage: true,
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenLastCalledWith(
        'table_column_created',
        { hasForeignKey: true, isArray: false },
        { project: projectRef }
      )
    })
  })

  describe('updateColumn', () => {
    it('keeps the column edit and foreign key in the same failing request', async () => {
      const queries: string[] = []
      mockPgMeta({ queries, failForeignKey: true })
      const result = await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        selectedTable: { ...baseTable, columns: [idColumn, orgIdColumn] },
        payload: { name: 'team_id' },
        foreignKeyRelations: [
          { ...activeOrgFk, deletionAction: FOREIGN_KEY_CASCADE_ACTION.CASCADE },
        ],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(result?.error).toBeDefined()
      expect(mockTrack).not.toHaveBeenCalled()
      expect(expectTransaction(queries)).toMatch(
        /DROP CONSTRAINT IF EXISTS fk_users_org_id.*RENAME COLUMN org_id TO team_id.*ADD FOREIGN KEY \(team_id\) REFERENCES public.organizations/s
      )
    })

    it('does not save a partial edit if the existing primary key constraint is unavailable', async () => {
      const queries: string[] = []
      mockPgMeta({ queries })

      const result = await updateColumn({
        projectRef,
        connectionString,
        originalColumn: idColumn,
        payload: { name: 'user_id', isPrimaryKey: false },
        selectedTable: baseTable,
        track: mockTrack,
      })

      expect(result?.error).toBeDefined()
      expect(queries).toHaveLength(0)
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('sends a rename and primary key replacement in a single transaction', async () => {
      const queries: string[] = []
      mockPgMeta({ queries })

      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        payload: { name: 'team_id', isPrimaryKey: true },
        selectedTable: { ...baseTable, columns: [idColumn, orgIdColumn] },
        primaryKey: { id: 1, name: 'users_pkey', type: 'p' },
        track: mockTrack,
      })

      expect(queries).toHaveLength(1)
      expect(queries[0].match(/BEGIN;|COMMIT;/g)).toEqual(['BEGIN;', 'COMMIT;'])
      expect(queries[0]).toMatch(
        /BEGIN;.*DROP CONSTRAINT users_pkey;.*RENAME COLUMN org_id TO team_id;.*ADD PRIMARY KEY \(id, team_id\);.*COMMIT;/s
      )
      expect(mockTrack).toHaveBeenCalledOnce()
    })

    it('removes the original name from a composite key when renaming and demoting a column', async () => {
      const queries: string[] = []
      mockPgMeta({ queries })

      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        payload: { name: 'team_id', isPrimaryKey: false },
        selectedTable: {
          ...baseTable,
          columns: [idColumn, orgIdColumn],
          primary_keys: [
            ...baseTable.primary_keys,
            { ...baseTable.primary_keys[0], name: 'org_id' },
          ],
        },
        primaryKey: { id: 1, name: 'users_pkey', type: 'p' },
      })

      expect(queries).toHaveLength(1)
      expect(queries[0]).toContain('ADD PRIMARY KEY (id)')
    })

    it('falls back to originalColumn for isArray when payload omits type', async () => {
      mockPgMeta()

      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: arrayColumn,
        payload: { name: 'labels' },
        selectedTable: baseTable,
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith(
        'table_column_updated',
        { hasForeignKey: false, isArray: true },
        { project: projectRef }
      )
    })

    it('scopes hasForeignKey to the edited column across removals, renames, and fallback relations', async () => {
      mockPgMeta()

      // Removing the column's FK reports hasForeignKey: false even though existingForeignKeyRelations still contains it
      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        payload: { comment: 'no longer linked' },
        selectedTable: baseTable,
        foreignKeyRelations: [removedOrgFk],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenLastCalledWith(
        'table_column_updated',
        { hasForeignKey: false, isArray: false },
        { project: projectRef }
      )

      // An active FK on another column does not count for the column being edited
      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: idColumn,
        payload: { comment: 'updated' },
        selectedTable: baseTable,
        foreignKeyRelations: [activeOrgFk],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenLastCalledWith(
        'table_column_updated',
        { hasForeignKey: false, isArray: false },
        { project: projectRef }
      )

      // Renaming the column matches the updated source name in foreignKeyRelations
      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        payload: { name: 'organization_id' },
        selectedTable: baseTable,
        foreignKeyRelations: [
          { ...activeOrgFk, columns: [{ source: 'organization_id', target: 'id' }] },
        ],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenLastCalledWith(
        'table_column_updated',
        { hasForeignKey: true, isArray: false },
        { project: projectRef }
      )

      // Falling back to existingForeignKeyRelations scopes to originalColumn.name
      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        payload: { comment: 'updated' },
        selectedTable: baseTable,
        foreignKeyRelations: [],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenLastCalledWith(
        'table_column_updated',
        { hasForeignKey: true, isArray: false },
        { project: projectRef }
      )

      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: idColumn,
        payload: { comment: 'updated' },
        selectedTable: baseTable,
        foreignKeyRelations: [],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenLastCalledWith(
        'table_column_updated',
        { hasForeignKey: false, isArray: false },
        { project: projectRef }
      )
    })

    it('skips tracking on no-op saves and tracks FK-only updates', async () => {
      mockPgMeta()

      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        payload: {},
        selectedTable: baseTable,
        foreignKeyRelations: [activeOrgFk],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(mockTrack).not.toHaveBeenCalled()

      await updateColumn({
        projectRef,
        connectionString,
        originalColumn: orgIdColumn,
        payload: {},
        selectedTable: baseTable,
        foreignKeyRelations: [removedOrgFk],
        existingForeignKeyRelations: [existingOrgFk],
        track: mockTrack,
      })

      expect(mockTrack).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith(
        'table_column_updated',
        { hasForeignKey: false, isArray: false },
        { project: projectRef }
      )
    })
  })

  describe('duplicateTable', () => {
    it('propagates a sequence failure from the same transaction as the copy', async () => {
      const queries: string[] = []
      mockPgMeta({ queries, failSequence: true })
      await expect(
        duplicateTable(
          projectRef,
          connectionString,
          { name: 'users_copy' },
          {
            duplicateTable: baseTable,
            isRLSEnabled: true,
            isDuplicateRows: true,
            foreignKeyRelations: [],
          }
        )
      ).rejects.toThrow()

      expect(queries).toHaveLength(1)
      expect(expectTransaction(queries)).toMatch(
        /CREATE TABLE public.users_copy.*INSERT INTO public.users_copy.*setval\(pg_get_serial_sequence\('public.users_copy', 'id'\).*ENABLE ROW LEVEL SECURITY/s
      )
    })

    it('skips both the insert and sequence updates for a structure-only copy', async () => {
      const queries: string[] = []
      mockPgMeta({ queries, table: { ...baseTable, name: 'users_copy' } })
      await duplicateTable(
        projectRef,
        connectionString,
        { name: 'users_copy' },
        {
          duplicateTable: baseTable,
          isRLSEnabled: false,
          isDuplicateRows: false,
          foreignKeyRelations: [],
        }
      )
      const sql = expectTransaction(queries)
      expect(sql).toContain('CREATE TABLE public.users_copy')
      expect(sql).not.toMatch(/INSERT INTO|setval\(|ENABLE ROW LEVEL SECURITY/)
    })
  })

  describe('updateTable', () => {
    it('uses the destination for column edits after moving and renaming the table', async () => {
      const queries: string[] = []
      const table = { ...baseTable, columns: [idColumn, orgIdColumn] }
      mockPgMeta({ queries, table })
      await updateTable({
        ...updateTableArgs,
        table,
        payload: { schema: 'archive', name: 'accounts' },
        columns: [{ ...idField, name: 'user_id' }, newEmailField],
      })
      expect(expectTransaction(queries)).toMatch(
        /ALTER TABLE public.users SET SCHEMA archive;.*ALTER TABLE archive.users RENAME TO accounts;.*ALTER TABLE archive.accounts DROP COLUMN org_id.*ALTER TABLE archive.accounts RENAME COLUMN id TO user_id;.*ALTER TABLE archive.accounts ADD COLUMN email/s
      )
    })

    it('reports persisted changes and columnCountChanged without firing table_column_* events', async () => {
      mockPgMeta()

      const noOpResult = await updateTable({
        ...updateTableArgs,
        payload: {},
        columns: [idField],
      })

      expect(noOpResult).toMatchObject({
        hasChanges: false,
        columnCountChanged: false,
      })
      expect(mockTrack).not.toHaveBeenCalled()

      const renameResult = await updateTable({
        ...updateTableArgs,
        payload: { name: 'accounts' },
        columns: [idField],
      })

      expect(renameResult).toMatchObject({
        hasChanges: true,
        columnCountChanged: false,
      })
      expect(mockTrack).not.toHaveBeenCalled()

      const addColumnResult = await updateTable({
        ...updateTableArgs,
        payload: {},
        columns: [idField, newEmailField],
      })

      expect(addColumnResult).toMatchObject({
        hasChanges: true,
        columnCountChanged: true,
      })
      expect(mockTrack).not.toHaveBeenCalled()
    })

    describe('primary key', () => {
      const tableWithOrgId: RetrieveTableResult = {
        ...baseTable,
        columns: [idColumn, orgIdColumn],
      }
      const orgIdField: ColumnField = {
        ...idField,
        id: '10.3',
        name: 'org_id',
        isPrimaryKey: false,
        isIdentity: false,
      }
      const primaryKey = { id: 1, name: 'users_pkey', type: 'p' }
      const save = async (columns: ColumnField[]) => {
        const queries: string[] = []
        mockPgMeta({ table: tableWithOrgId, queries })
        const result = await updateTable({
          ...updateTableArgs,
          table: tableWithOrgId,
          payload: {},
          columns,
          primaryKey,
        })
        return { queries, result }
      }

      it('leaves the primary key alone when a key column is only renamed', async () => {
        const { queries, result } = await save([{ ...idField, name: 'user_id' }, orgIdField])

        expect(queries.some((query) => query.includes('RENAME COLUMN'))).toBe(true)
        expect(queries.some((query) => query.includes('DROP CONSTRAINT'))).toBe(false)
        expect(queries.some((query) => query.includes('PRIMARY KEY'))).toBe(false)
        expect(result).toMatchObject({ hasChanges: true })
      })

      it('leaves the primary key alone when only an unrelated column changes', async () => {
        const { queries } = await save([idField, { ...orgIdField, name: 'organization_id' }])

        expect(queries.some((query) => query.includes('RENAME COLUMN'))).toBe(true)
        expect(queries.some((query) => query.includes('DROP CONSTRAINT'))).toBe(false)
        expect(queries.some((query) => query.includes('PRIMARY KEY'))).toBe(false)
      })

      it('drops and re-adds the primary key, keeping its order, when a column is added to it', async () => {
        const { queries } = await save([{ ...orgIdField, isPrimaryKey: true }, idField])

        expect(queries.some((query) => query.includes('DROP CONSTRAINT users_pkey'))).toBe(true)
        expect(queries.some((query) => query.includes('ADD PRIMARY KEY (id, org_id)'))).toBe(true)
      })
    })

    describe('rewriting a foreign key while its source column is renamed', () => {
      const tableWithOrgId: RetrieveTableResult = {
        ...baseTable,
        columns: [idColumn, orgIdColumn],
      }
      const orgIdField: ColumnField = {
        ...idField,
        id: '10.3',
        name: 'org_id',
        isPrimaryKey: false,
        isIdentity: false,
      }
      const run = (queries: string[], failRename: boolean, failForeignKey = false) => {
        mockPgMeta({ table: tableWithOrgId, failRename, failForeignKey, queries })
        return updateTable({
          ...updateTableArgs,
          table: tableWithOrgId,
          payload: {},
          columns: [idField, { ...orgIdField, name: 'organization_id' }],
          existingForeignKeyRelations: [existingOrgFk],
          foreignKeyRelations: [
            { ...activeOrgFk, deletionAction: FOREIGN_KEY_CASCADE_ACTION.CASCADE },
          ],
        })
      }
      it('targets the renamed column when replacing the key', async () => {
        const queries: string[] = []
        await run(queries, false)
        expect(expectTransaction(queries)).toMatch(
          /DROP CONSTRAINT IF EXISTS fk_users_org_id.*RENAME COLUMN org_id TO organization_id.*ADD FOREIGN KEY \(organization_id\) REFERENCES public.organizations \(id\).*ON DELETE CASCADE/s
        )
      })

      it('refreshes table metadata but preserves pending foreign key edits on failure', async () => {
        const queryClient = getQueryClient()
        const tableEditorKey = tableEditorKeys.tableEditor(projectRef, tableWithOrgId.id)
        const foreignKeysKey = databaseKeys.foreignKeyConstraints(projectRef, 'public')
        queryClient.setQueryData(tableEditorKey, {})
        queryClient.setQueryData(foreignKeysKey, [])

        await expect(run([], false, true)).rejects.toThrow()

        expect(queryClient.getQueryState(tableEditorKey)?.isInvalidated).toBe(true)
        // The editor keeps pending foreign key edits only while this list stays as it was loaded.
        expect(queryClient.getQueryState(foreignKeysKey)?.isInvalidated).toBe(false)
      })

      it('does not issue a second request against the original name on rename failure', async () => {
        const queries: string[] = []
        await expect(run(queries, true)).rejects.toThrow()
        expect(queries).toHaveLength(1)
        expect(expectTransaction(queries)).toContain('ADD FOREIGN KEY (organization_id)')
      })
    })

    describe("rewriting a foreign key while columns are renamed to each other's names", () => {
      const labelColumn: SafePostgresColumn = {
        ...idColumn,
        id: '10.4',
        name: 'label',
        format: 'text',
        data_type: 'text',
        is_identity: false,
        identity_generation: null,
      }
      const tableWithLabel: RetrieveTableResult = {
        ...baseTable,
        columns: [idColumn, orgIdColumn, labelColumn],
      }
      const field = (column: SafePostgresColumn, name: string): ColumnField => ({
        ...idField,
        id: column.id,
        name,
        isPrimaryKey: false,
        isIdentity: false,
      })
      const swappedColumns = [idField, field(orgIdColumn, 'label'), field(labelColumn, 'org_id')]

      it.each([
        // The key still names the column as it was saved
        ['left on the saved source column', 'org_id'],
        // The key was picked again from the form, which already shows the new names
        ['picked again from the renamed column', 'label'],
      ])('stops before writing anything when the key is %s', async (_, source) => {
        const queries: string[] = []
        mockPgMeta({ table: tableWithLabel, queries })

        await expect(
          updateTable({
            ...updateTableArgs,
            table: tableWithLabel,
            payload: {},
            columns: swappedColumns,
            existingForeignKeyRelations: [existingOrgFk],
            foreignKeyRelations: [
              {
                ...activeOrgFk,
                columns: [{ source, target: 'id' }],
                deletionAction: FOREIGN_KEY_CASCADE_ACTION.CASCADE,
              },
            ],
          })
        ).rejects.toThrow(/renamed to each other's names/)

        expect(queries).toEqual([])
      })

      it('still saves the swap when no foreign key is being rewritten', async () => {
        const queries: string[] = []
        mockPgMeta({ table: tableWithLabel, queries })

        await updateTable({
          ...updateTableArgs,
          table: tableWithLabel,
          payload: {},
          columns: swappedColumns,
          existingForeignKeyRelations: [existingOrgFk],
          foreignKeyRelations: [activeOrgFk],
        })

        expect(queries.some((query) => query.includes('RENAME COLUMN'))).toBe(true)
      })
    })

    it('rejects the whole save without reporting success if adding a column fails', async () => {
      const queries: string[] = []
      mockPgMeta({ failAddColumn: true, queries })
      await expect(
        updateTable({
          ...updateTableArgs,
          payload: { rls_enabled: true },
          columns: [idField, newEmailField],
        })
      ).rejects.toThrow()

      expect(expectTransaction(queries)).toMatch(/ENABLE ROW LEVEL SECURITY.*ADD COLUMN email/s)
      expect(mockTrack).not.toHaveBeenCalled()
    })
  })
})
