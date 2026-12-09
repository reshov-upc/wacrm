import { describe, expect, it } from 'vitest'

import { realtimeTables, strayAuthUsersReads, transformMigration } from './tenant-sql.mjs'

describe('transformMigration', () => {
  it('rewrites public. references and function search_path', () => {
    const out = transformMigration(
      'CREATE FUNCTION public.f() RETURNS int LANGUAGE sql SET search_path = public AS $$ select 1 $$;\nGRANT EXECUTE ON FUNCTION public.f() TO PUBLIC;',
      'nanny_wacrm',
      'extensions'
    )
    expect(out).toContain('CREATE FUNCTION nanny_wacrm.f()')
    expect(out).toContain('SET search_path = nanny_wacrm, extensions')
    expect(out).toContain('TO PUBLIC')
  })

  it('never touches the shared auth.users trigger', () => {
    const out = transformMigration(
      'DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;\nCREATE TRIGGER on_auth_user_created\n  AFTER INSERT ON auth.users\n  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();',
      'parents_wacrm'
    )
    expect(out).not.toMatch(/on auth\.users/i)
    expect(out).not.toContain('CREATE TRIGGER')
  })

  it('stops backfills from cloning every existing login', () => {
    const out = transformMigration(
      'INSERT INTO public.profiles (user_id) SELECT u.id FROM auth.users u WHERE NOT EXISTS (SELECT 1);',
      'parents_wacrm'
    )
    expect(out).toContain('FROM (SELECT * FROM auth.users WHERE false) u')
    expect(strayAuthUsersReads(out)).toEqual([])
  })

  it('suffixes storage.objects policy names so tenants do not collide', () => {
    const out = transformMigration(
      'DROP POLICY IF EXISTS "chat media read" ON storage.objects;\nCREATE POLICY "chat media read" ON storage.objects FOR SELECT USING (is_account_member(1));',
      'parents_wacrm'
    )
    expect(out).toContain('DROP POLICY IF EXISTS "chat media read [parents_wacrm]" ON storage.objects')
    expect(out).toContain('CREATE POLICY "chat media read [parents_wacrm]" ON storage.objects')
  })

  it('refuses reserved and malformed schema names', () => {
    expect(() => transformMigration('select 1', 'public')).toThrow(/reserved/)
    expect(() => transformMigration('select 1', 'a; drop')).toThrow(/invalid/)
  })
})

describe('realtimeTables', () => {
  it('finds tables added to the publication', () => {
    expect(
      realtimeTables('ALTER PUBLICATION supabase_realtime ADD TABLE messages; ALTER PUBLICATION supabase_realtime ADD TABLE public.notifications;')
    ).toEqual(['messages', 'notifications'])
  })
})
