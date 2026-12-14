export type PublicDirectorySort = 'recommended' | 'name' | 'rating' | 'reviews'

export function sortPublicEstablishments<T extends { id: string; name?: string | null }>(
  establishments: T[] | null | undefined,
  summaries: Record<string, { average?: number | null; count?: number | null }> | null | undefined,
  sort?: PublicDirectorySort,
): T[]
