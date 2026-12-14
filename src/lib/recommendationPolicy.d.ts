export function supportsReportingService(reportingMode: string | null | undefined, requestedService?: string): boolean
export function matchesRecommendationConstraints(
  establishment: { type?: string; dot_classification?: string | null; reporting_mode?: string | null },
  selectedCategory?: string,
  selectedService?: string,
  getPublicCategory?: (type?: string, dotClassification?: string | null) => string | null,
): boolean
