export const supportsReportingService = (reportingMode, requestedService = 'all') => {
  if (requestedService === 'all') return true
  return reportingMode === requestedService || reportingMode === 'both'
}

export const matchesRecommendationConstraints = (establishment, selectedCategory = 'all', selectedService = 'all', getPublicCategory = () => null) => (
  (selectedCategory === 'all' || getPublicCategory(establishment.type, establishment.dot_classification) === selectedCategory)
  && supportsReportingService(establishment.reporting_mode, selectedService)
)
