export type LocationScope = 'national' | 'region' | 'city' | 'multi_city' | 'selected_branches'

export function normalizeLocationScopeValue(raw?: string | null): LocationScope | null {
  if (!raw || typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  if (clean === 'regional') return 'region'
  if (clean === 'national' || clean === 'region' || clean === 'city' || clean === 'multi_city' || clean === 'selected_branches') {
    return clean
  }
  return null
}

export function validateLocationScope(input: {
  locationScope: LocationScope | string | null | undefined
  cityId: string | null
  regionId: string | null
  applicableCityIds?: readonly string[] | null
  applicableBranchLabels?: readonly string[] | null
  locationRestrictionText?: string | null
}): {
  ok: boolean
  errors: Array<{
    code: string
    message: string
  }>
} {
  const errors: Array<{ code: string; message: string }> = []
  const scope = normalizeLocationScopeValue(input.locationScope)

  if (!scope) {
    errors.push({ code: 'INVALID_LOCATION_SCOPE', message: 'Location scope must be national, region, city, multi_city, or selected_branches.' })
    return { ok: false, errors }
  }

  const cityList = (input.applicableCityIds || []).filter(Boolean)
  const branchList = (input.applicableBranchLabels || []).filter(Boolean)

  if (scope === 'national') {
    if (input.cityId || input.regionId || cityList.length > 0 || branchList.length > 0) {
      errors.push({ code: 'NATIONAL_SCOPE_MUST_NOT_HAVE_CITY_OR_REGION', message: 'National scope must not have city, region, or branch restrictions.' })
    }
  } else if (scope === 'region') {
    if (!input.regionId) {
      errors.push({ code: 'REGION_REQUIRED_FOR_REGION_SCOPE', message: 'Region ID is required for region scope.' })
    }
    if (input.cityId) {
      errors.push({ code: 'REGION_SCOPE_MUST_NOT_HAVE_CITY', message: 'Region scope must not have a city specified.' })
    }
  } else if (scope === 'city') {
    if (!input.cityId) {
      errors.push({ code: 'CITY_REQUIRED_FOR_CITY_SCOPE', message: 'City ID is required for city scope.' })
    }
  } else if (scope === 'multi_city') {
    if (cityList.length < 2) {
      errors.push({ code: 'MULTI_CITY_REQUIRES_AT_LEAST_TWO_CITIES', message: 'Multi-city scope requires at least two applicable cities.' })
    }
  } else if (scope === 'selected_branches') {
    if (branchList.length === 0 && !input.locationRestrictionText?.trim()) {
      errors.push({ code: 'SELECTED_BRANCHES_REQUIRES_EVIDENCE', message: 'Selected-branches scope requires branch labels or restriction text.' })
    }
  }

  return { ok: errors.length === 0, errors }
}
