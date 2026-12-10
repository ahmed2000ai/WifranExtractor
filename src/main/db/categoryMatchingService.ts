import type { EntityMatchIssue } from '../../shared/types/entityMatching'

export async function matchOrCreateCategory(input: {
  categoryNameAr: string | null
  categoryNameEn: string | null
  autoCreate: boolean
}): Promise<{
  categoryId: string | null
  created: boolean
  issues: EntityMatchIssue[]
}> {
  void input
  throw new Error(
    'RETIRED_LEGACY_DB_WRITER: matchOrCreateCategory is retired under WPR-007F/WPR-009D. Taxonomy v1.0 categories are read-only from public.categories.'
  )
}
