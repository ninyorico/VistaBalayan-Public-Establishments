import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bed,
  Building2,
  ChevronRight,
  Clock,
  Compass,
  Filter,
  Globe,
  Hotel,
  Loader2,
  Mail,
  MapPin,
  MessageSquare,
  Navigation,
  Phone,
  Search,
  Sparkles,
  Star,
  X,
  ImagePlus,
  Flag,
  LogOut,
  UserRound,
} from 'lucide-react'
import React from 'react'
import { Button } from '../../components/ui/button'
import { Card, CardContent } from '../../components/ui/card'
import { Badge } from '../../components/ui/badge'
import { Input } from '../../components/ui/input'
import { Separator } from '../../components/ui/separator'
import { supabase } from '../../../lib/supabase'
import { hasPreferencesConsent } from '../../../lib/consent'
import { getPublicCache, invalidatePublicCache, setPublicCache } from '../../../lib/publicCache'
import { sortPublicEstablishments } from '../../../lib/directorySort'
import { matchesRecommendationConstraints } from '../../../lib/recommendationPolicy'
import PublicAccount from './PublicAccount'
import GoogleSignInButton from '../../components/GoogleSignInButton'

interface Establishment {
  id: string
  name: string
  type: string
  dot_classification?: string | null
  address: string
  contact_number: string
  description: string
  images: string[]
  opening_hours: string
  website_url: string
  email: string
  amenities?: string
  featured?: boolean
  total_rooms?: number
  reporting_mode?: 'visitor' | 'accommodation' | 'both' | null
  latitude?: number
  longitude?: number
  entrance_fee?: number | string | null
  entrance_fee_currency?: string | null
  entrance_fee_verified_at?: string | null
  entrance_fee_verified_by?: string | null
}

interface RatingBreakdown {
  1: number
  2: number
  3: number
  4: number
  5: number
}

interface RatingSummary {
  average: number
  count: number
  breakdown: RatingBreakdown
  commentCount: number
  positivePercentage?: number | null
  satisfactionScore?: number | null
  eligibility?: string
  visitorRating?: number
}

type PublicRatingSummaryRow = {
  establishment_id: string
  average_rating: number | null
  rating_count: number
  one_star_count?: number
  two_star_count?: number
  three_star_count?: number
  four_star_count?: number
  five_star_count?: number
  comment_count?: number
  positive_rating_percentage?: number | null
  customer_satisfaction_score?: number | null
  feedback_eligibility?: string
}

interface RatingReview {
  id?: string | null
  establishment_id: string
  rating: number
  comment: string | null
  reviewer_name: string | null
  created_at: string
  photo_path?: string | null
  reviewer_avatar_url?: string | null
}

type RecommendationContext = {
  reason: string
  distance: number | null
  score: number
  signals: string[]
  reasonCode: 'distance' | 'search_match' | 'category_preference' | 'viewed_category' | 'featured' | 'public_fallback'
}

type RecommendationEntry = Establishment & RecommendationContext & {
  publicCategory: string
  primarySignalKey: string
}

interface UserLocation {
  latitude: number
  longitude: number
}

interface BehaviorProfile {
  viewedIds: string[]
  categoryClicks: Record<string, number>
  searches: string[]
  searchCounts: Record<string, number>
}

const BEHAVIOR_KEY = 'vistabalayan_public_behavior_v1'
const RATING_VISITOR_KEY = 'vistabalayan_public_rating_visitor_v1'
const LEGACY_LOCAL_RATINGS_KEY = 'vistabalayan_public_local_ratings_v1'
const LEGACY_REVIEW_PREFIX = 'Reviewed by '
const PUBLIC_ESTABLISHMENTS_CACHE_KEY = 'public:establishments:v1'
const PUBLIC_ESTABLISHMENTS_CACHE_TTL = 60_000
const PUBLIC_RATING_SUMMARY_CACHE_TTL = 30_000
const PUBLIC_REVIEW_CACHE_TTL = 30_000
const emptyBreakdown: RatingBreakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }

const createEmptyRatingSummary = (): RatingSummary => ({ average: 0, count: 0, breakdown: { ...emptyBreakdown }, commentCount: 0 })
const emptyRatingSummary = createEmptyRatingSummary()
const INAPPROPRIATE_REVIEW_PATTERN = /(^|[^a-z0-9])(asshole|bastard|bitch|bullshit|cunt|dick|fuck|fucker|motherfucker|nigger|piss|porn|shit|slut|whore|putang\s*ina|tangina|tanga|gago|gaga|napakagago|napakagaga|ulol|tarantado|leche|lecheng|pakyu|burat|kantot|iyot)([^a-z0-9]|$)/i

const reviewReportOptions = [
  { value: 'offensive', label: 'Offensive or abusive language' },
  { value: 'harassment', label: 'Harassment or hate speech' },
  { value: 'spam', label: 'Spam or advertising' },
  { value: 'misleading', label: 'False or misleading information' },
  { value: 'privacy', label: 'Personal information' },
  { value: 'other', label: 'Other' },
] as const

const categories = [
  { id: 'all', name: 'All stays', icon: Search },
  { id: 'Resort', name: 'Resorts', icon: Hotel },
  { id: 'Hotel', name: 'Hotels', icon: Building2 },
]

const serviceFilters = [
  { id: 'all', name: 'All services' },
  { id: 'visitor', name: 'Day-tour' },
  { id: 'accommodation', name: 'Accommodation' },
] as const

const emptyBehavior: BehaviorProfile = {
  viewedIds: [],
  categoryClicks: {},
  searches: [],
  searchCounts: {},
}

const getPublicCategory = (type = '', dotClassification: string | null = '') => {
  const normalizedType = type.toLowerCase()
  const normalizedClass = String(dotClassification || '').toLowerCase().trim()
  const isResort = normalizedClass === 'res' || normalizedClass.includes('resort') || normalizedType.includes('resort') || normalizedType.includes('pool') || normalizedType.includes('farm')
  if (isResort) return 'Resort'

  const accommodationClasses = ['htl', 'apa', 'inn', 'pen', 'mot', 'eco', 'hms', 'cmp', 'oth']
  if (accommodationClasses.includes(normalizedClass) || normalizedClass.includes('hotel') || normalizedClass.includes('apartelle') || normalizedClass.includes('tourist inn') || normalizedClass.includes('pension') || normalizedClass.includes('motel') || normalizedClass.includes('eco-lodge') || normalizedClass.includes('home stay') || normalizedClass.includes('glamping')) return 'Hotel'
  if (normalizedType.includes('hotel') || normalizedType.includes('inn') || normalizedType.includes('lodge')) return 'Hotel'
  return null
}

const supportsService = (establishment: Establishment, service: string) => matchesRecommendationConstraints(establishment, 'all', service)

const getSafeRecommendationReason = (reason: string) => {
  if (/places you viewed|similar to .*viewed/i.test(reason)) return 'AI explanation is temporarily unavailable for this recommendation.'
  return reason
}

const getCategoryIcon = (type: string, dotClassification: string | null = '') => {
  return getPublicCategory(type, dotClassification) === 'Hotel' ? Building2 : Hotel
}

const PUBLIC_LISTING_REAL_PINS: Record<string, UserLocation> = {
  'Altina Beach House Resort': { latitude: 13.9345996, longitude: 120.7362971 },
  'Aurora Resort': { latitude: 13.9455882, longitude: 120.711106 },
  'Espineli Inn and Pavilion': { latitude: 13.9407521, longitude: 120.7280871 },
  Henaida: { latitude: 13.9282729, longitude: 120.716604 },
  'Hotel Casa Ilustre': { latitude: 13.9504005, longitude: 120.7299843 },
  'Kalika Balayan': { latitude: 13.9511297, longitude: 120.6834398 },
  'King & Queen Resorts': { latitude: 13.9475094, longitude: 120.7091793 },
  'La Georgina Resorts': { latitude: 13.9444017, longitude: 120.7599171 },
  'La Jamayca Resort': { latitude: 13.9231998, longitude: 120.7076709 },
  'La Piscina Resort': { latitude: 13.9421314, longitude: 120.7397857 },
  'Magsino Chokdee Farm': { latitude: 13.9648288, longitude: 120.7624942 },
  'Malabanan Swimming Pool': { latitude: 13.9425817, longitude: 120.7362508 },
  'My Place Resort': { latitude: 13.9465681, longitude: 120.7501423 },
  'Palayan Inn': { latitude: 13.94481, longitude: 120.7105529 },
  'Soggiorno Lorenzana': { latitude: 13.9517933, longitude: 120.6822078 },
  'Soler Sea Resort': { latitude: 13.9299726, longitude: 120.7625559 },
  'Souq Salamanca': { latitude: 13.9454597, longitude: 120.6665522 },
  'Summer8 Resort': { latitude: 13.9447157, longitude: 120.7397152 },
  "Valentino's Hotel": { latitude: 13.9607313, longitude: 120.726657 },
  'Viktoria Garden Resort': { latitude: 13.9330076, longitude: 120.7221941 },
  'Villa Beadoy Resorts and Pavilion': { latitude: 13.9441293, longitude: 120.7403224 },
  'Villa Casa Mia': { latitude: 13.974437, longitude: 120.7632905 },
  'Villa Scarlet Garden Resort': { latitude: 13.94959, longitude: 120.6992248 },
}

const isValidCoordinates = (latitude: unknown, longitude: unknown) => {
  const numericLatitude = Number(latitude)
  const numericLongitude = Number(longitude)
  return Number.isFinite(numericLatitude)
    && Number.isFinite(numericLongitude)
    && numericLatitude >= -90
    && numericLatitude <= 90
    && numericLongitude >= -180
    && numericLongitude <= 180
    && !(numericLatitude === 0 && numericLongitude === 0)
}

const isSameCoordinate = (left: UserLocation, right: UserLocation) => (
  Math.abs(left.latitude - right.latitude) < 0.000001
  && Math.abs(left.longitude - right.longitude) < 0.000001
)

const readLocationPinFromAmenities = (amenities = '') => {
  const match = amenities.match(/\[LOCATION_PIN:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\]/)
  if (!match) return null
  const latitude = Number(match[1])
  const longitude = Number(match[2])
  return isValidCoordinates(latitude, longitude) ? { latitude, longitude } : null
}

const getStoredLocation = (establishment: Establishment) => {
  const latitude = Number(establishment.latitude)
  const longitude = Number(establishment.longitude)
  if (isValidCoordinates(latitude, longitude)) {
    return { latitude, longitude }
  }
  const amenitiesPin = readLocationPinFromAmenities(establishment.amenities || '')
  if (amenitiesPin) return amenitiesPin
  return PUBLIC_LISTING_REAL_PINS[establishment.name] || null
}

const hasExactLocation = (establishment: Establishment) => Boolean(getStoredLocation(establishment))

const getLocationQuery = (establishment: Establishment) => {
  const storedLocation = getStoredLocation(establishment)
  if (storedLocation) return `${storedLocation.latitude},${storedLocation.longitude}`
  return establishment.address || establishment.name
}

const getOpenStreetMapEmbedUrl = (establishment: Establishment) => {
  const storedLocation = getStoredLocation(establishment)
  if (!storedLocation) return `https://www.openstreetmap.org/export/embed.html?bbox=120.7132%2C13.9185%2C120.7532%2C13.9585&layer=mapnik`
  const { latitude, longitude } = storedLocation
  const delta = 0.006
  return `https://www.openstreetmap.org/export/embed.html?bbox=${longitude - delta}%2C${latitude - delta}%2C${longitude + delta}%2C${latitude + delta}&layer=mapnik&marker=${latitude}%2C${longitude}`
}
const getGoogleMapsDirectionsUrl = (establishment: Establishment, origin?: UserLocation | null) => {
  const storedLocation = getStoredLocation(establishment)
  const destination = storedLocation
    ? `${storedLocation.latitude},${storedLocation.longitude}`
    : getLocationQuery(establishment)
  const originParam = origin ? `&origin=${origin.latitude},${origin.longitude}` : ''
  return `https://www.google.com/maps/dir/?api=1${originParam}&destination=${encodeURIComponent(destination)}&travelmode=driving`
}
const readBehavior = (): BehaviorProfile => {
  if (typeof window === 'undefined') return emptyBehavior
  if (!hasPreferencesConsent()) return emptyBehavior
  try {
    const stored = window.localStorage.getItem(BEHAVIOR_KEY)
    const parsed = stored ? JSON.parse(stored) : {}
    return {
      ...emptyBehavior,
      ...parsed,
      categoryClicks: { ...emptyBehavior.categoryClicks, ...(parsed.categoryClicks || {}) },
      searchCounts: { ...emptyBehavior.searchCounts, ...(parsed.searchCounts || {}) },
    }
  } catch {
    return emptyBehavior
  }
}

const saveBehavior = (behavior: BehaviorProfile) => {
  if (typeof window === 'undefined' || !hasPreferencesConsent()) return
  window.localStorage.setItem(BEHAVIOR_KEY, JSON.stringify(behavior))
}

const getRatingVisitorToken = () => {
  if (typeof window === 'undefined') return 'server-rendered-visitor'

  const existing = window.localStorage.getItem(RATING_VISITOR_KEY)
  if (existing) return existing

  const token = typeof window.crypto?.randomUUID === 'function'
    ? window.crypto.randomUUID()
    : `visitor-${Date.now()}-${Math.random().toString(36).slice(2)}`
  window.localStorage.setItem(RATING_VISITOR_KEY, token)
  return token
}

const getAuthAvatarUrl = (user: { user_metadata?: Record<string, unknown> | null } | null) => {
  const value = user?.user_metadata?.avatar_url || user?.user_metadata?.picture
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

const getAuthDisplayName = (user: { email?: string | null; user_metadata?: Record<string, unknown> | null } | null) => {
  const metadata = user?.user_metadata || {}
  const metadataName = [metadata.full_name, metadata.name, metadata.display_name]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
  if (metadataName) return metadataName.trim().slice(0, 80)
  return user?.email?.split('@')[0]?.trim().slice(0, 80) || ''
}

const persistGoogleProfileAvatar = async (user: { id: string; email?: string | null; user_metadata?: Record<string, unknown> | null } | null) => {
  const avatarUrl = getAuthAvatarUrl(user)
  if (!user || !avatarUrl) return
  const { data: existing } = await supabase.from('public_user_profiles').select('avatar_url').eq('id', user.id).maybeSingle()
  if (!existing?.avatar_url) {
    await supabase.from('public_user_profiles').upsert({
      id: user.id,
      display_name: getAuthDisplayName(user),
      avatar_url: avatarUrl,
    }, { onConflict: 'id' })
  }
}

const buildLegacyReviewComment = (reviewerName: string, comment: string) => {
  const prefix = `${LEGACY_REVIEW_PREFIX}${reviewerName.trim()}`.slice(0, 120)
  const trimmedComment = comment.trim()
  if (!trimmedComment) return prefix.slice(0, 500)
  return `${prefix}\n${trimmedComment}`.slice(0, 500)
}

const getReviewDisplay = (review: RatingReview) => {
  const reviewerName = review.reviewer_name?.trim()
  const comment = review.comment?.trim() || ''

  if (reviewerName) {
    return { reviewerName, comment }
  }

  if (comment.startsWith(LEGACY_REVIEW_PREFIX)) {
    const withoutPrefix = comment.slice(LEGACY_REVIEW_PREFIX.length)
    const [nameLine, ...commentLines] = withoutPrefix.split('\n')
    const legacyReviewerName = nameLine.trim()
    if (legacyReviewerName) {
      return {
        reviewerName: legacyReviewerName,
        comment: commentLines.join('\n').trim(),
      }
    }
  }

  return { reviewerName: 'Anonymous visitor', comment }
}

const sortReviewsForDisplay = (reviews: RatingReview[]) => {
  return [...reviews].sort((a, b) => {
    const aHasComment = getReviewDisplay(a).comment.length > 0
    const bHasComment = getReviewDisplay(b).comment.length > 0
    if (aHasComment !== bHasComment) return aHasComment ? -1 : 1
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  })
}

const summarizeRatings = (ratings: Array<{ establishment_id: string; average_rating: number | null; rating_count: number; one_star_count?: number; two_star_count?: number; three_star_count?: number; four_star_count?: number; five_star_count?: number; comment_count?: number; positive_rating_percentage?: number | null; customer_satisfaction_score?: number | null; feedback_eligibility?: string }>) => {
  return ratings.reduce<Record<string, RatingSummary>>((acc, item) => {
    if (!item.establishment_id) return acc

    acc[item.establishment_id] = {
      average: typeof item.average_rating === 'number' ? item.average_rating : 0,
      count: item.rating_count || 0,
      breakdown: {
        1: item.one_star_count || 0,
        2: item.two_star_count || 0,
        3: item.three_star_count || 0,
        4: item.four_star_count || 0,
        5: item.five_star_count || 0,
      },
      commentCount: item.comment_count || 0,
      positivePercentage: item.positive_rating_percentage,
      satisfactionScore: item.customer_satisfaction_score,
      eligibility: item.feedback_eligibility,
    }
    return acc
  }, {})
}

const summarizeReviewRows = (reviews: Array<{ establishment_id: string; rating: number; comment?: string | null }>) => {
  const grouped = reviews.reduce<Record<string, Array<{ rating: number; comment?: string | null }>>>((acc, review) => {
    if (!acc[review.establishment_id]) acc[review.establishment_id] = []
    acc[review.establishment_id].push(review)
    return acc
  }, {})
  return Object.fromEntries(Object.entries(grouped).map(([establishmentId, rows]) => {
    const breakdown: RatingBreakdown = { ...emptyBreakdown }
    rows.forEach(({ rating }) => { if (rating >= 1 && rating <= 5) breakdown[rating as keyof RatingBreakdown] += 1 })
    return [establishmentId, {
      average: rows.reduce((sum, row) => sum + Number(row.rating), 0) / rows.length,
      count: rows.length,
      breakdown,
      commentCount: rows.filter((row) => Boolean(row.comment?.trim())).length,
    }]
  })) as Record<string, RatingSummary>
}

const normalizeListingImages = (value: unknown): string[] => {
  let candidates: unknown[] = []
  if (Array.isArray(value)) {
    candidates = value
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        candidates = Array.isArray(parsed) ? parsed : []
      } catch {
        candidates = []
      }
    } else if (trimmed) {
      candidates = [trimmed]
    }
  }

  return Array.from(new Set(candidates.filter((image): image is string => {
    if (typeof image !== 'string' || !image.trim()) return false
    const normalized = image.trim()
    if (normalized.startsWith('data:image/')) return true
    try {
      const parsed = new URL(normalized)
      return parsed.protocol === 'https:' || parsed.protocol === 'http:'
    } catch {
      return false
    }
  }).map((image) => image.trim())))
}

const ListingPhoto = ({ sources, alt, className }: { sources: string[]; alt: string; className: string }) => {
  const [sourceIndex, setSourceIndex] = React.useState(0)
  React.useEffect(() => setSourceIndex(0), [sources])
  const source = sources[sourceIndex]
  if (!source) return null
  return <img src={source} alt={alt} className={className} referrerPolicy="no-referrer" onError={() => setSourceIndex((current) => current + 1)} />
}

const normalizePublicEstablishment = (establishment: Establishment): Establishment => ({
  ...establishment,
  images: normalizeListingImages(establishment.images),
})

export default function TourismHome() {
  const [establishments, setEstablishments] = useState<Establishment[]>([])
  const [filtered, setFiltered] = useState<Establishment[]>([])
  const [loading, setLoading] = useState(true)
  const [searchTerm, setSearchTerm] = useState('')
  const [selectedType, setSelectedType] = useState('all')
  const [selectedService, setSelectedService] = useState<(typeof serviceFilters)[number]['id']>('all')
  const [directorySort, setDirectorySort] = useState<'recommended' | 'rating' | 'reviews' | 'name'>('recommended')
  const [selectedEstablishment, setSelectedEstablishment] = useState<Establishment | null>(null)
  const [selectedPhotoIndex, setSelectedPhotoIndex] = useState(0)
  const [behavior, setBehavior] = useState<BehaviorProfile>(emptyBehavior)
  const [ratingSummaries, setRatingSummaries] = useState<Record<string, RatingSummary>>({})
  const [ratingVisitorToken, setRatingVisitorToken] = useState('')
  const [authUser, setAuthUser] = useState<{ id: string; email?: string | null; email_confirmed_at?: string | null; provider?: string; display_name?: string; avatar_url?: string } | null>(null)
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authMessage, setAuthMessage] = useState('')
  const [authOtp, setAuthOtp] = useState('')
  const [pendingVerificationEmail, setPendingVerificationEmail] = useState(() => typeof window === 'undefined' ? '' : window.localStorage.getItem('vistabalayan_pending_signup_email_v1') || '')
  const [authBusy, setAuthBusy] = useState(false)
  const [submittingRating, setSubmittingRating] = useState(false)
  const [ratingMessage, setRatingMessage] = useState('')
  const [selectedReviewRating, setSelectedReviewRating] = useState(0)
  const [reviewerName, setReviewerName] = useState('')
  const [reviewComment, setReviewComment] = useState('')
  const [reviewPhoto, setReviewPhoto] = useState<File | null>(null)
  const [reviewPhotoPreview, setReviewPhotoPreview] = useState('')
  const [ratingReviews, setRatingReviews] = useState<Record<string, RatingReview[]>>({})
  const [userLocation, setUserLocation] = useState<UserLocation | null>(null)
  const [routeDistances, setRouteDistances] = useState<Record<string, number>>({})
  const [locationStatus, setLocationStatus] = useState<'idle' | 'loading' | 'ready' | 'blocked'>('idle')
  const [routeStatus, setRouteStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [mobileDiscoveryPanel, setMobileDiscoveryPanel] = useState<'recommendations' | 'nearest' | null>(null)
  const [discoveryMode, setDiscoveryMode] = useState<'default' | 'expanded'>('default')
  const [recommendationExplanations, setRecommendationExplanations] = useState<Record<string, string>>({})
  const [showSelectedMap, setShowSelectedMap] = useState(false)
  const [reportingReview, setReportingReview] = useState<RatingReview | null>(null)
  const [reportReason, setReportReason] = useState<typeof reviewReportOptions[number]['value'] | ''>('')
  const [reportDetails, setReportDetails] = useState('')
  const [submittingReport, setSubmittingReport] = useState(false)
  const [selectedRecommendationContext, setSelectedRecommendationContext] = useState<RecommendationContext | null>(null)
  const [recommendationExplanation, setRecommendationExplanation] = useState('')
  const [recommendationExplanationLoading, setRecommendationExplanationLoading] = useState(false)
  const [recommendationExplanationError, setRecommendationExplanationError] = useState('')
  const [accountModalOpen, setAccountModalOpen] = useState(false)
  const recommendationExplanationRequests = useRef(new Map<string, Promise<string | null>>())

  useEffect(() => {
    const modalOpen = Boolean(mobileDiscoveryPanel || selectedEstablishment || reportingReview)
    if (!modalOpen) return

    const scrollY = window.scrollY
    const previousBodyStyles = {
      overflow: document.body.style.overflow,
      position: document.body.style.position,
      top: document.body.style.top,
      width: document.body.style.width,
      touchAction: document.body.style.touchAction,
    }

    document.body.style.overflow = 'hidden'
    document.body.style.position = 'fixed'
    document.body.style.top = `-${scrollY}px`
    document.body.style.width = '100%'
    document.body.style.touchAction = 'none'

    return () => {
      document.body.style.overflow = previousBodyStyles.overflow
      document.body.style.position = previousBodyStyles.position
      document.body.style.top = previousBodyStyles.top
      document.body.style.width = previousBodyStyles.width
      document.body.style.touchAction = previousBodyStyles.touchAction
      window.scrollTo(0, scrollY)
    }
  }, [mobileDiscoveryPanel, selectedEstablishment, reportingReview])

  useEffect(() => {
    if (!mobileDiscoveryPanel) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileDiscoveryPanel(null)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [mobileDiscoveryPanel])

  useEffect(() => {
    let cancelled = false

    if (!userLocation) {
      setRouteDistances({})
      setRouteStatus('idle')
      return () => { cancelled = true }
    }

    const destinations = establishments
      .map((est) => ({ establishment: est, coords: getStoredLocation(est) }))
      .filter((item): item is { establishment: Establishment; coords: UserLocation } => Boolean(item.coords))

    if (destinations.length === 0) {
      setRouteDistances({})
      setRouteStatus('ready')
      return () => { cancelled = true }
    }

    const controller = new AbortController()
    const routeTimeout = window.setTimeout(() => controller.abort(), 20000)

    setRouteStatus('loading')
    Promise.allSettled(
      destinations.map(async ({ establishment, coords }) => {
        const routeCoordinates = `${userLocation.longitude},${userLocation.latitude};${coords.longitude},${coords.latitude}`
        const response = await fetch(`https://router.project-osrm.org/route/v1/driving/${routeCoordinates}?overview=false`, { signal: controller.signal })
        if (!response.ok) return null
        const result = await response.json() as { routes?: Array<{ distance?: number }> }
        const meters = result.routes?.[0]?.distance
        const isUsableDistance = typeof meters === 'number'
          && Number.isFinite(meters)
          && (meters > 0 || isSameCoordinate(userLocation, coords))
        return isUsableDistance ? [establishment.id, meters / 1000] as [string, number] : null
      })
    )
      .then((results) => {
        if (cancelled) return
        const validEntries = results
          .map((result) => result.status === 'fulfilled' ? result.value : null)
          .filter((entry): entry is [string, number] => Boolean(entry))
        setRouteDistances(Object.fromEntries(validEntries))
        setRouteStatus(validEntries.length > 0 ? 'ready' : 'error')
      })
      .catch(() => {
        if (!cancelled) {
          setRouteDistances({})
          setRouteStatus('error')
        }
      })
      .finally(() => window.clearTimeout(routeTimeout))

    return () => {
      cancelled = true
      controller.abort()
      window.clearTimeout(routeTimeout)
    }
  }, [establishments, userLocation])

  useEffect(() => {
    setBehavior(readBehavior())
    const visitorToken = getRatingVisitorToken()
    setRatingVisitorToken(visitorToken)
    fetchEstablishments(visitorToken)
    const syncPublicUser = (user: { id: string; email?: string | null; email_confirmed_at?: string | null; app_metadata?: { provider?: string }; user_metadata?: Record<string, unknown> } | null) => {
      setAuthUser(user ? { id: user.id, email: user.email, email_confirmed_at: user.email_confirmed_at, provider: user.app_metadata?.provider, display_name: getAuthDisplayName(user), avatar_url: getAuthAvatarUrl(user) } : null)
      setReviewerName(user ? getAuthDisplayName(user) : '')
      void persistGoogleProfileAvatar(user)
    }
    void supabase.auth.getUser().then(({ data }) => syncPublicUser(data.user))
    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      const user = session?.user || null
      void syncPublicUser(user)
    })
    return () => authListener.subscription.unsubscribe()
  }, [])

  const signInForRating = async () => {
    setAuthMessage('')
    const normalizedEmail = authEmail.trim().toLowerCase()
    if (!normalizedEmail || !authPassword) {
      setAuthMessage('Enter your email address and password first.')
      return
    }
    const { error } = await supabase.auth.signInWithPassword({ email: normalizedEmail, password: authPassword })
    setAuthMessage(error ? error.message : 'Signed in. Confirm your email before submitting a rating.')
  }

  const signUpForRating = async () => {
    if (authBusy) return
    setAuthMessage('')
    const normalizedEmail = authEmail.trim().toLowerCase()
    if (!normalizedEmail || !authPassword) {
      setAuthMessage('Enter an email address and a password with at least 6 characters.')
      return
    }
    if (authPassword.length < 6) {
      setAuthMessage('Your password must be at least 6 characters long.')
      return
    }
    if (pendingVerificationEmail === normalizedEmail) {
      setAuthMessage('A verification email was already sent to this address. Enter the code below or choose Resend code.')
      return
    }
    setAuthBusy(true)
    try {
      const displayName = normalizedEmail.split('@')[0].slice(0, 80)
      const { data, error } = await supabase.auth.signUp({
        email: normalizedEmail,
        password: authPassword,
        options: { data: { display_name: displayName, full_name: displayName, name: displayName } },
      })
      if (error) {
        setAuthMessage(error.message)
        return
      }
      if (data.user?.identities && data.user.identities.length === 0) {
        setAuthMessage('An account already exists for this email. Use Sign in or Forgot password instead.')
        return
      }
      if (data.session) {
        setAuthMessage('Account created and signed in. Confirm your email before submitting a rating.')
        return
      }
      setPendingVerificationEmail(normalizedEmail)
      window.localStorage.setItem('vistabalayan_pending_signup_email_v1', normalizedEmail)
      setAuthOtp('')
      setAuthMessage('We sent a verification message to your email. Enter the 6-digit code below to finish creating your account.')
    } finally {
      setAuthBusy(false)
    }
  }

  const verifyRatingEmail = async () => {
    setAuthMessage('')
    const normalizedEmail = pendingVerificationEmail.trim().toLowerCase()
    const token = authOtp.trim()
    if (!normalizedEmail || !/^\d{6}$/.test(token)) {
      setAuthMessage('Enter the 6-digit code sent to your email.')
      return
    }
    const { error } = await supabase.auth.verifyOtp({ email: normalizedEmail, token, type: 'signup' })
    setAuthMessage(error ? error.message : 'Email verified. You are now signed in and can submit your rating.')
    if (!error) {
      setPendingVerificationEmail('')
      window.localStorage.removeItem('vistabalayan_pending_signup_email_v1')
      setAuthOtp('')
    }
  }

  const resendRatingEmailCode = async () => {
    const normalizedEmail = pendingVerificationEmail.trim().toLowerCase()
    if (!normalizedEmail) return
    const { error } = await supabase.auth.resend({ type: 'signup', email: normalizedEmail })
    setAuthMessage(error ? error.message : 'A new verification code was sent to your email.')
  }

  const sendPasswordRecovery = async () => {
    setAuthMessage('')
    if (!authEmail.trim()) {
      setAuthMessage('Enter your email address first.')
      return
    }
    const { error } = await supabase.auth.resetPasswordForEmail(authEmail.trim(), { redirectTo: `${window.location.origin}/account` })
    setAuthMessage(error ? error.message : 'If an account exists for that email, a password-recovery message was sent.')
  }

  const signOutPublicUser = async () => {
    await supabase.auth.signOut()
    setAuthMessage('You are signed out.')
  }

  const verifiedPublicAccount = Boolean(authUser?.email_confirmed_at)

  const fetchEstablishments = async (visitorToken = ratingVisitorToken) => {
    setLoading(true)
    const cached = getPublicCache<Establishment[]>(PUBLIC_ESTABLISHMENTS_CACHE_KEY)
    const result = cached
      ? { data: cached, error: null }
      : await supabase
        .from('establishments')
        .select('id, name, type, dot_classification, reporting_mode, address, contact_number, description, images, opening_hours, website_url, email, amenities, featured, total_rooms')
                .eq('status', 'active')
        .order('name')

    if (!result.error && result.data) {
      if (!cached) setPublicCache(PUBLIC_ESTABLISHMENTS_CACHE_KEY, result.data, PUBLIC_ESTABLISHMENTS_CACHE_TTL)
      const publicStays = result.data.filter((est) => getPublicCategory(est.type, est.dot_classification)).map(normalizePublicEstablishment)
      setEstablishments(publicStays)
      setFiltered(publicStays)
      await fetchRatingSummaries(publicStays.map((est) => est.id), visitorToken)
    }
    setLoading(false)
  }

  const fetchRatingSummaries = async (establishmentIds: string[], visitorToken = ratingVisitorToken) => {
    if (establishmentIds.length === 0) return

    const cacheKey = `public:rating-summaries:v2:${[...establishmentIds].sort().join(',')}`
    const cached = getPublicCache<PublicRatingSummaryRow[]>(cacheKey)
    const result = cached
      ? { data: cached, error: null }
      : await supabase
        .from('establishment_rating_summaries')
        .select('establishment_id, average_rating, rating_count, one_star_count, two_star_count, three_star_count, four_star_count, five_star_count, comment_count, positive_rating_percentage, customer_satisfaction_score, feedback_eligibility')
        .in('establishment_id', establishmentIds)

    if (!result.error && result.data) {
      if (!cached) setPublicCache(cacheKey, result.data, PUBLIC_RATING_SUMMARY_CACHE_TTL)
      const summaries = summarizeRatings(result.data)
      const missingIds = establishmentIds.filter((id) => !summaries[id] || summaries[id].count === 0)
      if (missingIds.length > 0) {
        const reviewResult = await supabase
          .from('establishment_rating_reviews')
          .select('establishment_id, rating, comment')
          .in('establishment_id', missingIds)
        if (!reviewResult.error && reviewResult.data?.length) {
          Object.assign(summaries, summarizeReviewRows(reviewResult.data))
        }
      }
      setRatingSummaries((current) => ({ ...current, ...summaries }))
    }
  }

  const fetchRatingReviews = async (establishmentId: string) => {
    const cacheKey = `public:rating-reviews:${establishmentId}`
    const cached = getPublicCache<RatingReview[]>(cacheKey)
    let data = cached
    let error: { message: string } | null = null

    if (!cached) {
      const result = await supabase
        .from('establishment_rating_reviews')
        .select('id, establishment_id, rating, comment, reviewer_name, photo_path, reviewer_avatar_url, created_at')
        .eq('establishment_id', establishmentId)
        .order('created_at', { ascending: false })
        .limit(50)
      data = result.data as RatingReview[] | null
      error = result.error

      if (error) {
        const legacyResult = await supabase
          .from('establishment_rating_reviews')
          .select('establishment_id, rating, comment, created_at')
          .eq('establishment_id', establishmentId)
          .order('created_at', { ascending: false })
          .limit(50)
        data = (legacyResult.data || []).map((item) => ({ id: null, ...item, reviewer_name: null, photo_path: null }))
        error = legacyResult.error
      }
    }

    if (!error && data) {
      const reviews = sortReviewsForDisplay(data)
      if (!cached) setPublicCache(cacheKey, reviews, PUBLIC_REVIEW_CACHE_TTL)
      setRatingReviews((current) => ({ ...current, [establishmentId]: reviews }))
    }
  }

  const submitRating = async () => {
    if (!selectedEstablishment || submittingRating || selectedReviewRating < 1) return
    if (!verifiedPublicAccount) {
      setRatingMessage('To provide a rating or review, please create an account or sign in using Google or email. Only verified accounts can submit feedback to help maintain the reliability and accountability of establishment ratings.')
      return
    }
    const visitorToken = ratingVisitorToken || getRatingVisitorToken()
    if (!ratingVisitorToken) setRatingVisitorToken(visitorToken)

    setSubmittingRating(true)
    setRatingMessage('')

    const name = reviewerName.trim() || getAuthDisplayName(authUser)
    if (!name) {
      setRatingMessage('Your account does not have a display name yet. Open Account and save your profile before submitting a review.')
      setSubmittingRating(false)
      return
    }

    const comment = reviewComment.trim()
    if (INAPPROPRIATE_REVIEW_PATTERN.test(`${name} ${comment}`)) {
      setRatingMessage('Please remove inappropriate language before submitting your review.')
      setSubmittingRating(false)
      return
    }

    let photoPath: string | null = null
    if (reviewPhoto) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(reviewPhoto.type) || reviewPhoto.size > 5 * 1024 * 1024) {
        setRatingMessage('Choose a JPG, PNG, or WebP photo up to 5 MB.')
        setSubmittingRating(false)
        return
      }
      const extension = reviewPhoto.name.split('.').pop()?.toLowerCase() || 'jpg'
      photoPath = `${selectedEstablishment.id}/${crypto.randomUUID()}.${extension}`
      const { error: uploadError } = await supabase.storage.from('review-photos').upload(photoPath, reviewPhoto, {
        cacheControl: '3600',
        contentType: reviewPhoto.type,
        upsert: false,
      })
      if (uploadError) {
        setRatingMessage(uploadError.message.toLowerCase().includes('bucket not found')
          ? 'Photo upload is temporarily unavailable. The review photo storage is not enabled yet.'
          : `Photo upload failed: ${uploadError.message}`)
        setSubmittingRating(false)
        return
      }
    }

    if (!authUser) {
      setSubmittingRating(false)
      return
    }

    await supabase.from('public_user_profiles').upsert({
      id: authUser.id,
      display_name: name,
      avatar_url: authUser.avatar_url || null,
    }, { onConflict: 'id' })

    const { error } = await supabase.rpc('submit_establishment_rating', {
      p_establishment_id: selectedEstablishment.id,
      p_visitor_token: visitorToken,
      p_rating: selectedReviewRating,
      p_comment: comment || null,
      p_reviewer_name: name,
      p_photo_path: photoPath,
    })

    if (error) {
      setRatingMessage(error.message || 'Your review could not be saved. Please try again.')
    } else {
      setRatingMessage('Thanks, your review was saved with your account name.')
      setReviewComment('')
      setReviewPhoto(null)
      setReviewPhotoPreview('')
      invalidatePublicCache(`public:rating-reviews:${selectedEstablishment.id}`)
      invalidatePublicCache(`public:rating-summaries:v2:${[...establishments.map((est) => est.id)].sort().join(',')}`)
      await fetchRatingSummaries(establishments.map((est) => est.id), visitorToken)
      await fetchRatingReviews(selectedEstablishment.id)
    }

    setSubmittingRating(false)
  }

  const reportReview = (review: RatingReview) => {
    if (!review.id) {
      window.alert('This review cannot be reported until the review service is updated.')
      return
    }
    setReportingReview(review)
    setReportReason('')
    setReportDetails('')
  }

  const submitReviewReport = async () => {
    if (!reportingReview?.id || !reportReason || submittingReport) return
    const selectedReason = reviewReportOptions.find((option) => option.value === reportReason)?.label || 'Other'
    const details = reportDetails.trim()
    if (reportReason === 'other' && details.length < 3) return
    const reason = details ? `${selectedReason}: ${details}` : selectedReason
    setSubmittingReport(true)
    const visitorToken = ratingVisitorToken || getRatingVisitorToken()
    if (!ratingVisitorToken) setRatingVisitorToken(visitorToken)
    const { error } = await supabase.rpc('report_establishment_rating', {
      p_rating_id: reportingReview.id,
      p_reporter_token: visitorToken,
      p_reason: reason,
    })
    setSubmittingReport(false)
    if (error) {
      window.alert(error.message.includes('duplicate') ? 'You have already reported this review.' : 'The report could not be submitted. Please try again.')
      return
    }
    setReportingReview(null)
    setReportReason('')
    setReportDetails('')
    window.alert('Thank you. Your report was sent to the Tourism Officer for review.')
  }

  useEffect(() => {
    let results = establishments
    if (searchTerm) {
      const term = searchTerm.toLowerCase()
      results = results.filter((e) =>
        e.name.toLowerCase().includes(term) ||
        e.address.toLowerCase().includes(term) ||
        getPublicCategory(e.type)?.toLowerCase().includes(term) ||
        (e.description && e.description.toLowerCase().includes(term))
      )
    }
    if (selectedType !== 'all') {
      results = results.filter((e) => getPublicCategory(e.type) === selectedType)
    }
    results = results.filter((e) => supportsService(e, selectedService))
    results = sortPublicEstablishments(results, ratingSummaries, directorySort)
    setFiltered(results)
  }, [searchTerm, selectedType, selectedService, establishments, directorySort, ratingSummaries])


  useEffect(() => {
    if (!searchTerm.trim()) return
    const handle = window.setTimeout(() => {
      const term = searchTerm.trim()
      const next = {
        ...behavior,
        searches: [term, ...behavior.searches.filter((s) => s !== term)].slice(0, 8),
        searchCounts: {
          ...behavior.searchCounts,
          [term.toLowerCase()]: (behavior.searchCounts[term.toLowerCase()] || 0) + 1,
        },
      }
      setBehavior(next)
      saveBehavior(next)
    }, 650)
    return () => window.clearTimeout(handle)
  }, [searchTerm])

  const handleCategoryChange = (category: string) => {
    setSelectedType(category)
    const next = {
      ...behavior,
      categoryClicks: {
        ...behavior.categoryClicks,
        [category]: (behavior.categoryClicks[category] || 0) + 1,
      },
    }
    setBehavior(next)
    saveBehavior(next)
  }

  const getDistanceCacheKey = (distance: number | null) => (
    typeof distance === 'number' && Number.isFinite(distance) && distance > 0 ? distance.toFixed(1) : 'unavailable'
  )

  const getSavedRecommendationExplanation = (establishmentId: string, distance: number | null) => {
    const distanceKey = getDistanceCacheKey(distance)
    const cacheKey = `public:recommendation-explanation-v13:${establishmentId}:${distanceKey}`
    const persistentCacheKey = `vistabalayan_public_ai_explanation_v13:${establishmentId}:${distanceKey}`
    const cached = getPublicCache<string>(cacheKey)
    if (cached) return cached
    if (!hasPreferencesConsent()) {
      try {
        window.localStorage.removeItem(persistentCacheKey)
      } catch {
        // Ignore storage access failures; the in-memory cache remains available.
      }
      return null
    }
    try {
      const saved = window.localStorage.getItem(persistentCacheKey)
      if (saved) setPublicCache(cacheKey, saved, 30 * 24 * 60 * 60_000)
      return saved
    } catch {
      return null
    }
  }

  const saveRecommendationExplanation = (establishmentId: string, explanation: string) => {
    setRecommendationExplanations((current) => ({ ...current, [establishmentId]: explanation }))
    return explanation
  }

  const requestRecommendationExplanation = (establishment: Establishment, context: RecommendationContext) => {
    const safeDistance = typeof context.distance === 'number' && Number.isFinite(context.distance) && context.distance > 0
      ? context.distance
      : null
    const distanceKey = getDistanceCacheKey(safeDistance)
    const requestKey = `${establishment.id}:${distanceKey}`
    const cached = getSavedRecommendationExplanation(establishment.id, safeDistance)
    if (cached) return Promise.resolve(saveRecommendationExplanation(establishment.id, cached))

    const pending = recommendationExplanationRequests.current.get(requestKey)
    if (pending) return pending

    const request = (async () => {
      const response = await fetch('/api/recommendation-explanation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          establishment: {
            name: establishment.name,
            category: getPublicCategory(establishment.type, establishment.dot_classification),
            address: establishment.address,
            averageRating: ratingSummaries[establishment.id]?.average,
            reviewCount: ratingSummaries[establishment.id]?.count,
          },
          recommendation: {
            reasonCode: context.reasonCode,
          },
        }),
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok || typeof result.explanation !== 'string') throw new Error(result.error || 'Unable to explain this recommendation')
      const cacheKey = `public:recommendation-explanation-v13:${establishment.id}:${distanceKey}`
      const persistentCacheKey = `vistabalayan_public_ai_explanation_v13:${establishment.id}:${distanceKey}`
      setRecommendationExplanations((current) => ({ ...current, [establishment.id]: result.explanation }))
      if (!result.fallback) {
        setPublicCache(cacheKey, result.explanation, 30 * 24 * 60 * 60_000)
        if (hasPreferencesConsent()) {
          try {
            window.localStorage.setItem(persistentCacheKey, result.explanation)
          } catch {
            // The in-memory cache still prevents duplicate requests during this visit.
          }
        }
      }
      return saveRecommendationExplanation(establishment.id, result.explanation as string)
    })()
      .catch((error) => {
        const message = error instanceof Error ? error.message : 'Unable to create an explanation right now.'
        console.warn('Recommendation explanation unavailable:', message)
        setRecommendationExplanationError(message)
        return null
      })
      .finally(() => recommendationExplanationRequests.current.delete(requestKey))

    recommendationExplanationRequests.current.set(requestKey, request)
    return request
  }

  const prefetchRecommendationExplanations = () => {
    setRecommendationExplanationError('')
    void (async () => {
      for (const establishment of recommendations) {
        await requestRecommendationExplanation(establishment, {
          reason: establishment.reason,
          distance: typeof establishment.distance === 'number' ? establishment.distance : null,
          score: typeof establishment.score === 'number' ? establishment.score : 0,
          signals: establishment.signals || [],
          reasonCode: establishment.reasonCode,
        })
      }
    })()
  }

  const openDetails = (establishment: Establishment & Partial<RecommendationContext>) => {
    const recommendationContext = typeof establishment.reason === 'string'
      ? {
          reason: establishment.reason,
          distance: typeof establishment.distance === 'number' ? establishment.distance : null,
          score: typeof establishment.score === 'number' ? establishment.score : 0,
          signals: Array.isArray(establishment.signals) ? establishment.signals : [],
          reasonCode: establishment.reasonCode || 'public_fallback',
        }
      : null
    setSelectedRecommendationContext(recommendationContext)
    setRecommendationExplanationError('')
    if (recommendationContext) {
      const distanceKey = getDistanceCacheKey(recommendationContext.distance)
      const cachedExplanation = getSavedRecommendationExplanation(establishment.id, recommendationContext.distance)
      const pending = recommendationExplanationRequests.current.get(`${establishment.id}:${distanceKey}`)
      const explanationRequest = pending || requestRecommendationExplanation(establishment, recommendationContext)
      setRecommendationExplanation(cachedExplanation || '')
      setRecommendationExplanationLoading(!cachedExplanation)
      void explanationRequest.then((explanation) => {
        setRecommendationExplanation(explanation || '')
        setRecommendationExplanationLoading(false)
      })
    } else {
      setRecommendationExplanation('')
      setRecommendationExplanationLoading(false)
    }
    setSelectedEstablishment(establishment)
    setSelectedPhotoIndex(0)
    setShowSelectedMap(false)
    setRatingMessage('')
    setSelectedReviewRating(ratingSummaries[establishment.id]?.visitorRating || 0)
    setReviewerName(authUser?.display_name || '')
    setReviewComment('')
    fetchRatingReviews(establishment.id)
    const next = {
      ...behavior,
      viewedIds: [establishment.id, ...behavior.viewedIds.filter((id) => id !== establishment.id)].slice(0, 12),
    }
    setBehavior(next)
    saveBehavior(next)
  }

  const getMobileFriendlyLocation = (
    onSuccess: (location: UserLocation) => void,
    onError: () => void,
  ) => {
    if (!navigator.geolocation) {
      onError()
      return
    }

    const handleSuccess = (position: GeolocationPosition) => {
      const { latitude, longitude } = position.coords
      if (!isValidCoordinates(latitude, longitude)) {
        onError()
        return
      }
      onSuccess({ latitude, longitude })
    }

    navigator.geolocation.getCurrentPosition(
      handleSuccess,
      () => {
        navigator.geolocation.getCurrentPosition(
          handleSuccess,
          onError,
          { enableHighAccuracy: false, timeout: 15000, maximumAge: 300000 }
        )
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
    )
  }

  const requestLocation = () => {
    setLocationStatus('loading')
    setRouteStatus('idle')
    setRouteDistances({})
    const locationTimeout = window.setTimeout(() => {
      setLocationStatus((current) => current === 'loading' ? 'blocked' : current)
    }, 30000)
    getMobileFriendlyLocation(
      (location) => {
        window.clearTimeout(locationTimeout)
        setUserLocation(location)
        setLocationStatus('ready')
      },
      () => {
        window.clearTimeout(locationTimeout)
        setLocationStatus('blocked')
      }
    )
  }

  const openDiscovery = () => {
    setDiscoveryMode((current) => current === 'expanded' ? 'default' : 'expanded')
    if (!userLocation && locationStatus !== 'loading') requestLocation()
  }

  const recommendations = useMemo(() => {
    const viewedIds = new Set(behavior.viewedIds)
    const viewedCategories = new Set(
      establishments
        .filter((est) => viewedIds.has(est.id))
        .map((est) => getPublicCategory(est.type, est.dot_classification))
        .filter(Boolean)
    )

    const scored = (establishments
      .filter((est) => !viewedIds.has(est.id))
      .filter((est) => selectedType === 'all' || getPublicCategory(est.type, est.dot_classification) === selectedType)
      .filter((est) => supportsService(est, selectedService))
      .map((est) => {
        const publicCategory = getPublicCategory(est.type, est.dot_classification) || 'Resort'
        const rawDistance = userLocation ? routeDistances[est.id] ?? null : null
        const distance = typeof rawDistance === 'number' && Number.isFinite(rawDistance) && rawDistance > 0 ? rawDistance : null
        const categoryBoost = behavior.categoryClicks[publicCategory] || 0
        const viewedCategoryMatch = viewedCategories.has(publicCategory)
        const searchMatches = Object.entries(behavior.searchCounts)
          .filter(([term]) => `${est.name} ${est.description || ''} ${est.type} ${est.address}`.toLowerCase().includes(term))
          .sort(([, countA], [, countB]) => countB - countA)
        const searchBoost = searchMatches.reduce((boost, [, count]) => boost + Math.min(count * 4, 20), 0)
        const featuredBoost = est.featured ? 8 : 0
        const distanceScore = distance === null ? 0 : Math.max(0, 100 - distance * 18)
        const score = distanceScore + categoryBoost * 7 + (viewedCategoryMatch ? 4 : 0) + searchBoost + featuredBoost
        const signals = [
          ...(distance !== null ? [{ key: 'distance', text: `About ${distance.toFixed(1)} km by road from your location.`, weight: distanceScore }] : []),
          ...(searchMatches.length > 0 ? [{ key: 'search', text: `Matches your search for "${searchMatches[0][0]}".`, weight: searchBoost }] : []),
          ...(categoryBoost > 0 ? [{ key: 'category', text: `Fits your interest in ${publicCategory.toLowerCase()} stays.`, weight: categoryBoost * 7 }] : []),
          ...(viewedCategoryMatch ? [{ key: 'viewed-category', text: `Similar to the ${publicCategory.toLowerCase()} places you viewed.`, weight: 4 }] : []),
          ...(featuredBoost > 0 ? [{ key: 'featured', text: 'A featured destination to discover.', weight: featuredBoost }] : []),
        ].sort((a, b) => b.weight - a.weight)
        const primarySignal = signals[0] || { key: `category:${publicCategory}`, text: `A ${publicCategory.toLowerCase()} listing in Balayan.`, weight: 0 }
        return {
          ...est,
          publicCategory,
          distance,
          score,
          reason: primarySignal.text,
          signals: signals.slice(0, 3).map((signal) => signal.text),
          primarySignalKey: primarySignal.key,
          reasonCode: primarySignal.key === 'search' ? 'search_match' : primarySignal.key === 'category' ? 'category_preference' : primarySignal.key === 'viewed-category' ? 'viewed_category' : primarySignal.key === 'distance' ? 'distance' : primarySignal.key === 'featured' ? 'featured' : 'public_fallback',
        }
      })
      .filter(Boolean)) as RecommendationEntry[]
    const sortedScored = scored.sort((a, b) => b.score - a.score)

    const selected: typeof scored = []
    const usedSignalKeys = new Set<string>()
    const usedCategories = new Set<string>()
    for (const candidate of sortedScored) {
      if (selected.length >= 3) break
      if (usedSignalKeys.has(candidate.primarySignalKey) || usedCategories.has(candidate.publicCategory)) continue
      selected.push(candidate)
      usedSignalKeys.add(candidate.primarySignalKey)
      usedCategories.add(candidate.publicCategory)
    }
    if (selected.length < 3) {
      for (const candidate of sortedScored) {
        if (selected.length >= 3) break
        if (!selected.some((item) => item.id === candidate.id)) selected.push(candidate)
      }
    }
    return selected
  }, [establishments, behavior, userLocation, routeDistances, ratingSummaries, selectedType, selectedService])

  useEffect(() => {
    if (recommendations.length > 0 && (window.innerWidth >= 1024 || mobileDiscoveryPanel === 'recommendations')) {
      prefetchRecommendationExplanations()
    }
  }, [recommendations, mobileDiscoveryPanel])

  const nearestStays = useMemo(() => {
    if (!userLocation) {
      return establishments
        .filter((est) => Boolean(getStoredLocation(est)))
        .slice(0, 4)
        .map((est) => ({ ...est, distance: null as number | null }))
    }

    return establishments
      .map((est) => {
        const distance = routeDistances[est.id]
        return typeof distance === 'number' && Number.isFinite(distance) && distance > 0 ? { ...est, distance } : null
      })
      .filter((est): est is Establishment & { distance: number } => Boolean(est))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 4)
  }, [establishments, userLocation, routeDistances])

  const recommendationEmptyMessage = recommendations.length > 0
    ? ''
    : !userLocation
      ? 'Enable location to personalize recommendations by road distance.'
      : routeStatus === 'loading'
        ? 'Calculating road distances for available establishments…'
        : routeStatus === 'error'
          ? 'Road distance is temporarily unavailable. Try again later.'
          : 'No establishment matches your activity and location signals.'

  const selectedRating = selectedEstablishment ? ratingSummaries[selectedEstablishment.id] || emptyRatingSummary : emptyRatingSummary
  const selectedReviews = selectedEstablishment ? ratingReviews[selectedEstablishment.id] || [] : []
  const selectedPhotos = selectedEstablishment?.images?.filter((image) => typeof image === 'string' && image.trim().length > 0) || []
  const selectedPhoto = selectedPhotos[selectedPhotoIndex] || selectedPhotos[0]

  const openDirectionsToEstablishment = (establishment: Establishment) => {
    if (userLocation) {
      window.open(getGoogleMapsDirectionsUrl(establishment, userLocation), '_blank')
      return
    }

    // Open the exact saved pin immediately. If location permission succeeds,
    // replace the route with the visitor's actual starting point afterward.
    const directionsWindow = window.open(getGoogleMapsDirectionsUrl(establishment, null), '_blank')

    const navigateToDirections = (origin?: UserLocation | null) => {
      const directionsUrl = getGoogleMapsDirectionsUrl(establishment, origin)

      if (directionsWindow) {
        directionsWindow.location.href = directionsUrl
      } else {
        window.location.href = directionsUrl
      }
    }

    getMobileFriendlyLocation(
      (location) => {
        setUserLocation(location)
        setLocationStatus('ready')
        navigateToDirections(location)
      },
      () => {
        setLocationStatus('blocked')
        navigateToDirections(null)
      }
    )
  }

  return (
    <main className="min-h-[100dvh] bg-[#E0E5EC] text-[#193364]">
      <section className="relative overflow-hidden border-b border-[#AFB3B5] bg-[#E0E5EC] text-[#193364]">
        <img
          src="/balayan-church-hero.jpg"
          alt="Historic church and plaza in Balayan"
          className="absolute inset-0 h-full w-full object-cover opacity-42"
        />
        <div className="absolute inset-0 bg-[#E0E5EC]/30" />
        <div className="absolute inset-0 bg-gradient-to-r from-[#193364]/85 via-[#193364]/55 to-transparent" />
        <div className="relative mx-auto grid min-h-0 max-w-[1440px] grid-cols-1 items-center gap-8 px-5 py-10 sm:px-6 lg:min-h-[58dvh] lg:grid-cols-[1.15fr_0.85fr] lg:gap-12 lg:px-10 lg:py-12">
          <button type="button" onClick={() => setAccountModalOpen(true)} aria-label="Open account management" className="absolute right-5 top-10 z-20 inline-flex min-h-11 items-center gap-2 rounded-2xl border border-[#AFB3B5] bg-[#F5F8FF] px-3 text-sm font-semibold text-[#193364] shadow-[3px_3px_7px_rgba(163,177,198,0.35),-3px_-3px_7px_rgba(255,255,255,0.55)] transition hover:bg-[#E5E8E1] active:translate-y-[1px] sm:right-6 lg:right-10 lg:top-12">
            <UserRound className="h-5 w-5" strokeWidth={1.8} />
            <span>Account</span>
          </button>
          <div className="w-full lg:max-w-3xl">
            <Badge className="mb-5 rounded-full border-[#AFB3B5] bg-[#E5E8E1] px-4 py-2 text-sm font-medium text-[#193364] shadow-[inset_3px_3px_7px_rgba(163,177,198,0.35),inset_-3px_-3px_7px_rgba(255,255,255,0.65)] hover:bg-[#E5E8E1]">
              <Sparkles className="h-4 w-4" strokeWidth={1.8} />
              VistaBalayan travel guide
            </Badge>
            <h1 className="text-4xl font-semibold leading-[1.02] tracking-[-0.045em] text-white drop-shadow-[0_2px_4px_rgba(0,0,0,0.75)] sm:text-5xl lg:text-6xl">
              Find stays that fit your Balayan trip.
            </h1>
            <p className="mt-5 max-w-xl text-base leading-7 text-white/95 drop-shadow-[0_1px_3px_rgba(0,0,0,0.85)] sm:text-lg">
              Browse verified resorts and hotels, compare ratings, and view every uploaded listing photo.
            </p>
            <Card className="public-neumorphic-soft-surface mt-8 flex w-full flex-col gap-0 overflow-hidden rounded-[1.5rem] border-[#AFB3B5] p-3 text-[#193364]">
              <div className="relative">
                <Search className="absolute left-4 top-1/2 z-10 h-5 w-5 -translate-y-1/2 text-[#6C7895]" />
                <Input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Search resort, hotel, or address"
                  className="h-14 rounded-[1.25rem] border border-[#AFB3B5] bg-[#E0E5EC] pl-12 pr-4 text-base text-[#193364] shadow-[inset_3px_3px_6px_rgba(163,177,198,0.30),inset_-3px_-3px_6px_rgba(255,255,255,0.55)] placeholder:text-[#6C7895] focus-visible:border-[#193364]/45 focus-visible:ring-2 focus-visible:ring-[#193364]/20"
                />
              </div>
              <div className="mt-1 grid grid-cols-2 gap-2 lg:hidden">
                <Button
                  type="button"
                  onClick={() => setMobileDiscoveryPanel('nearest')}
                  aria-label="Show destinations near me"
                  className="h-11 justify-center rounded-2xl bg-[#193364] px-3 text-sm font-semibold text-white shadow-[5px_5px_10px_rgba(163,177,198,0.60),-5px_-5px_10px_rgba(255,255,255,0.52)] hover:bg-[#193364] active:translate-y-[1px]"
                >
                  <Navigation className="h-4 w-4" strokeWidth={1.8} />
                  Near me
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    setMobileDiscoveryPanel('recommendations')
                    if (!userLocation && locationStatus !== 'loading') requestLocation()
                  }}
                  aria-expanded={mobileDiscoveryPanel === 'recommendations'}
                  aria-label="Show personalized picks"
                  className="h-11 justify-center rounded-2xl bg-[#E5E8E1] px-3 text-sm font-semibold text-[#193364] shadow-[inset_3px_3px_7px_rgba(163,177,198,0.35),inset_-3px_-3px_7px_rgba(255,255,255,0.65)] hover:bg-[#F5F8FF] active:translate-y-[1px]"
                >
                  <Sparkles className="h-4 w-4" strokeWidth={1.8} />
                  AI picks
                </Button>
              </div>
            </Card>
          </div>

          <Card className="public-neumorphic-soft-surface hidden rounded-[2rem] text-[#193364] lg:mt-14 lg:block">
            <CardContent className="p-3 !pb-3">
              <div className="mb-5 flex items-start justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-[#323232]">{discoveryMode === 'expanded' ? 'Discovery picks' : 'Popular picks for you'}</p>
                  <h2 className="mt-1 text-2xl font-semibold tracking-[-0.025em]">{discoveryMode === 'expanded' ? 'Near you and matched to you' : 'Where to stay next'}</h2>
                </div>
                <Button
                  type="button"
                  onClick={openDiscovery}
                  disabled={locationStatus === 'loading'}
                  className="shrink-0 rounded-2xl bg-[#193364] px-4 py-2 text-sm font-semibold text-white shadow-[5px_5px_10px_rgba(163,177,198,0.60),-5px_-5px_10px_rgba(255,255,255,0.52)] hover:bg-[#193364] active:translate-y-[1px] disabled:cursor-wait disabled:opacity-80"
                >
                  {locationStatus === 'loading' && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />}
                  {locationStatus === 'loading' ? 'Finding...' : discoveryMode === 'expanded' ? 'Show less' : 'AI recommendations'}
                </Button>
              </div>
              {discoveryMode === 'expanded' ? (
                <div className="space-y-3">
                  <div>
                    <div className="mb-2 flex items-center gap-2">
                      <Sparkles className="h-4 w-4 text-[#193364]" strokeWidth={1.8} />
                      <p className="text-sm font-semibold text-[#193364]">AI-assisted recommendations</p>
                    </div>
                    <div className="space-y-2">
                      {recommendations.length > 0 ? recommendations.map((est) => (
                        <button key={est.id} type="button" onClick={() => openDetails(est)} className="w-full rounded-2xl border border-[#AFB3B5] bg-[#E5E8E1] p-3 text-left transition hover:bg-[#F5F8FF]">
                          <p className="truncate font-semibold text-[#193364]">{est.name}</p>
                          <RecommendationExplanationPreview
                            explanation={recommendationExplanations[est.id]}
                            fallback={getSafeRecommendationReason(est.reason)}
                            loading={recommendationExplanationRequests.current.has(`${est.id}:${getDistanceCacheKey(est.distance)}`)}
                          />
                        </button>
                      )) : (
                        <div className="rounded-2xl border border-dashed border-[#AFB3B5] bg-[#E5E8E1] p-4 text-sm text-slate-600" role="status">
                          <p className="font-semibold text-[#193364]">No establishment to recommend</p>
                          <p className="mt-1">{recommendationEmptyMessage}</p>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  {recommendations.map((est) => (
                    <button key={est.id} onClick={() => openDetails(est)} className="w-full rounded-2xl border border-[#AFB3B5] bg-[#E5E8E1] p-4 text-left transition hover:bg-[#F5F8FF] active:translate-y-[1px]">
                      <div className="flex items-start gap-3">
                        <div className="public-neumorphic-inset mt-0.5 flex h-10 w-10 items-center justify-center rounded-2xl text-[#193364]">
                          {React.createElement(getCategoryIcon(est.type), { className: 'h-5 w-5', strokeWidth: 1.8 })}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-semibold text-[#193364]">{est.name}</p>
                          <p className="mt-1 text-xs text-slate-500">{est.publicCategory}</p>
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </section>

      {accountModalOpen && (
        <div className="fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-[#193364]/45 p-4 backdrop-blur-sm sm:p-6" role="dialog" aria-modal="true" aria-label="Account management" onMouseDown={(event) => { if (event.target === event.currentTarget) setAccountModalOpen(false) }}>
          <div className="my-auto max-h-[calc(100dvh-2rem)] w-full max-w-3xl overflow-y-auto rounded-[2rem] bg-[#E0E5EC] shadow-[18px_18px_40px_rgba(14,33,70,.32),-8px_-8px_24px_rgba(255,255,255,.28)] sm:max-h-[calc(100dvh-3rem)]">
            <PublicAccount embedded onClose={() => setAccountModalOpen(false)} />
          </div>
        </div>
      )}

      <section className="mx-auto max-w-[1440px] px-5 py-8 sm:px-6 lg:px-10 lg:py-7">
        <Card className="rounded-[1.75rem] border-[#AFB3B5] bg-[#E0E5EC] shadow-[9px_9px_16px_rgba(163,177,198,0.60),-9px_-9px_16px_rgba(255,255,255,0.55)]">
          <CardContent className="flex flex-col gap-5 p-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-3">
              <div className="grid grid-cols-3 gap-2 sm:flex sm:flex-wrap">
              {categories.map((cat) => {
                const Icon = cat.icon
                return (
                  <Button
                    key={cat.id}
                    type="button"
                    onClick={() => handleCategoryChange(cat.id)}
                    variant={selectedType === cat.id ? 'default' : 'secondary'}
                    className={`w-full min-w-0 justify-center whitespace-nowrap rounded-2xl px-2 py-2.5 text-xs font-semibold shadow-none active:translate-y-[1px] sm:w-auto sm:px-4 sm:text-sm ${
                      selectedType === cat.id
                        ? 'bg-[#193364] text-white hover:bg-[#193364]'
                        : 'bg-[#E5E8E1] text-[#193364] hover:bg-[#AFB3B5]'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" strokeWidth={1.8} />
                    {cat.name}
                  </Button>
                )
              })}
            </div>
            <div className="flex flex-wrap gap-2" aria-label="Service availability filter">
              {serviceFilters.map((service) => (
                <Button key={service.id} type="button" onClick={() => setSelectedService(service.id)} variant={selectedService === service.id ? 'default' : 'secondary'} className={`rounded-2xl px-3 py-2 text-xs font-semibold shadow-none ${selectedService === service.id ? 'bg-[#0E5A72] text-white hover:bg-[#0E5A72]' : 'bg-[#E5E8E1] text-[#193364] hover:bg-[#AFB3B5]'}`}>
                  {service.name}
                </Button>
              ))}
            </div>
            <label className="flex items-center gap-2 text-sm font-medium text-slate-600">
              <span className="sr-only">Sort establishments</span>
              <select value={directorySort} onChange={(event) => setDirectorySort(event.target.value as typeof directorySort)} className="rounded-xl border border-[#AFB3B5] bg-[#E5E8E1] px-3 py-2 text-sm font-semibold text-[#193364] outline-none focus:ring-2 focus:ring-[#193364]">
                <option value="recommended">Recommended order</option>
                <option value="rating">Highest rating</option>
                <option value="reviews">Most reviewed</option>
                <option value="name">Name A–Z</option>
              </select>
            </label>
            </div>
            <div className="flex items-center gap-2 text-sm font-medium text-slate-600">
              <Filter className="h-4 w-4" strokeWidth={1.8} />
              Showing {filtered.length} establishments
            </div>
          </CardContent>
        </Card>
      </section>

      <section className="mx-auto grid max-w-[1440px] grid-cols-1 gap-6 px-5 pb-16 sm:px-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-7 lg:px-10">
        <div>
          {loading ? (
            <Card className="rounded-[2rem] border-[#AFB3B5] bg-[#E0E5EC] py-14 shadow-[0_24px_80px_rgba(14,90,114,0.08)]">
              <CardContent className="flex flex-col items-center justify-center gap-4 p-6">
                <div className="h-12 w-44 animate-pulse rounded-full bg-[#E5E8E1]" />
                <div className="grid w-full max-w-2xl grid-cols-1 gap-3 sm:grid-cols-3">
                  {[1, 2, 3].map((item) => <div key={item} className="h-32 animate-pulse rounded-3xl bg-[#f0f7f5]" />)}
                </div>
              </CardContent>
            </Card>
          ) : filtered.length === 0 ? (
            <Card className="rounded-[2rem] border-[#AFB3B5] bg-[#E0E5EC] p-12 text-center shadow-[0_24px_80px_rgba(14,90,114,0.08)]">
              <p className="text-slate-500">No resorts or hotels found. Try a different search.</p>
            </Card>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:gap-5 md:grid-cols-2 xl:grid-cols-3">
              {filtered.map((est) => {
                const Icon = getCategoryIcon(est.type, est.dot_classification)
                const displayImage = est.images && est.images.length > 0 ? est.images[0] : null
                const publicCategory = getPublicCategory(est.type, est.dot_classification)
                return (
                  <Card
                    key={est.id}
                    className="public-neumorphic-surface group h-full overflow-hidden rounded-[1.7rem] border-[#AFB3B5] py-0 transition duration-200 hover:-translate-y-1 hover:shadow-[12px_12px_20px_rgba(163,177,198,0.68),-12px_-12px_20px_rgba(255,255,255,0.62)]"
                  >
                    <button onClick={() => openDetails(est)} className="flex h-full w-full flex-col text-left active:translate-y-[1px]">
                      {displayImage ? (
                        <div className="relative aspect-[4/3] overflow-hidden bg-[#D8DEE7] sm:aspect-[16/9]">
                          <ListingPhoto sources={est.images} alt={est.name} className="block h-full w-full object-cover transition duration-500 group-hover:scale-105" />
                          {est.images.length > 1 && (
                            <Badge className="absolute bottom-3 right-3 rounded-full border-white/10 bg-[#193364]/75 px-3 py-1 text-xs font-semibold text-white shadow-lg hover:bg-[#193364]/75">
                              {est.images.length} photos
                            </Badge>
                          )}
                        </div>
                      ) : (
                        <div className="public-neumorphic-inset flex h-36 items-center justify-center sm:h-56">
                          <Icon className="h-14 w-14 text-[#6C9772]" strokeWidth={1.8} />
                        </div>
                      )}
                      <CardContent className="flex w-full flex-1 flex-col p-3 sm:p-5">
                        <div className="mb-3 flex items-start justify-between gap-3">
                          <h3 className="line-clamp-2 min-h-10 text-sm font-semibold leading-5 tracking-[-0.02em] text-slate-950 sm:min-h-12 sm:text-lg sm:leading-6">{est.name}</h3>
                          <Badge className="shrink-0 rounded-full bg-[#E5E8E1] px-3 py-1 text-xs font-semibold text-[#193364] shadow-none hover:bg-[#E5E8E1]">
                            {publicCategory}
                          </Badge>
                        </div>
                        <RatingDisplay summary={ratingSummaries[est.id]} className="mb-3" />
                        <div className="flex items-start gap-1.5 text-xs leading-4 text-slate-600 sm:gap-2 sm:text-sm sm:leading-5">
                          <MapPin className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.8} />
                          <span className="min-w-0 truncate whitespace-nowrap" title={est.address}>{est.address}</span>
                        </div>
                        <span className="mt-auto inline-flex items-center gap-1 pt-3 text-xs font-semibold text-[#193364] sm:pt-4 sm:text-sm">
                          View details <ChevronRight className="h-4 w-4 transition group-hover:translate-x-1" strokeWidth={1.8} />
                        </span>
                      </CardContent>
                    </button>
                  </Card>
                )
              })}
            </div>
          )}
        </div>

        <Card className="hidden h-fit rounded-[2rem] border-[#AFB3B5] bg-[#E0E5EC] shadow-[9px_9px_16px_rgba(163,177,198,0.60),-9px_-9px_16px_rgba(255,255,255,0.55)] lg:sticky lg:top-6 lg:block">
          <CardContent className="p-3 sm:p-5">
            <div className="mb-5 flex items-center justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-slate-500">Nearest picks</p>
                <h2 className="text-xl font-semibold tracking-[-0.025em] text-slate-950">{userLocation ? 'Close to you' : 'Nearby stays'}</h2>
                <p className="mt-1 max-w-56 text-xs leading-5 text-slate-500">
                  {locationStatus === 'loading'
                    ? 'Waiting for your phone GPS permission. This will stop if it takes too long.'
                    : userLocation && routeStatus === 'loading'
                      ? 'GPS found. Calculating routed road distances...'
                      : userLocation && routeStatus === 'error'
                        ? 'GPS found, but road distances are temporarily unavailable.'
                        : userLocation
                          ? 'Distances use routed road estimates when available.'
                          : 'Tap Improve with my location for distance-based results.'}
                </p>
              </div>
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[#E5E8E1] text-[#193364]">
                <Navigation className="h-5 w-5" strokeWidth={1.8} />
              </div>
            </div>
            <div className="space-y-3">
              {userLocation && routeStatus === 'loading' && (
                <div className="flex items-center gap-3 rounded-2xl border border-[#AFB3B5]/70 bg-[#F5F8FF] p-4 text-sm font-medium text-slate-600">
                  <Loader2 className="h-4 w-4 animate-spin text-[#193364]" strokeWidth={1.8} />
                  Calculating road distances...
                </div>
              )}
              {userLocation && routeStatus === 'error' && (
                <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-xs leading-5 text-amber-800">
                  Your GPS location was found, but the route-distance service did not respond. Tap retry, or open directions from any listing.
                </div>
              )}
              {userLocation && routeStatus === 'ready' && nearestStays.length === 0 && (
                <div className="rounded-2xl border border-[#AFB3B5]/70 bg-[#F5F8FF] p-4 text-xs leading-5 text-slate-600">
                  GPS is on, but road distances are not available for these pins right now. You can still open directions from any listing.
                </div>
              )}
              {nearestStays.map((est) => (
                <button key={est.id} onClick={() => openDetails(est)} className="w-full rounded-2xl border border-[#AFB3B5]/70 bg-[#F5F8FF] p-4 text-left transition hover:bg-[#E5E8E1] active:translate-y-[1px]">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-semibold leading-5 text-slate-950">{est.name}</p>
                      <p className="mt-1 text-sm text-slate-500">{getPublicCategory(est.type, est.dot_classification)}</p>
                    </div>
                    <Badge variant="outline" className="rounded-full border-[#AFB3B5] bg-[#F5F8FF] px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-[inset_3px_3px_7px_rgba(163,177,198,0.35),inset_-3px_-3px_7px_rgba(255,255,255,0.65)]">
                      {est.distance === null ? 'Use GPS' : `${est.distance.toFixed(1)} km route`}
                    </Badge>
                  </div>
                </button>
              ))}
            </div>
            {(locationStatus !== 'ready' || routeStatus === 'error' || (userLocation && routeStatus === 'ready' && nearestStays.length === 0)) && (
              <>
                <Button
                  onClick={requestLocation}
                  disabled={locationStatus === 'loading'}
                  variant="outline"
                  className="mt-5 w-full rounded-2xl border-slate-200 py-3 text-sm font-semibold text-slate-700 shadow-none hover:bg-[#F5F8FF] disabled:cursor-wait disabled:opacity-80"
                >
                  {locationStatus === 'loading' && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />}
                  {locationStatus === 'loading' ? 'Getting phone location...' : routeStatus === 'error' ? 'Retry GPS distance' : 'Improve with my location'}
                </Button>
                {locationStatus === 'blocked' && (
                  <p className="mt-3 rounded-2xl bg-amber-50 p-3 text-xs leading-5 text-amber-800">
                    Phone location did not respond or is blocked. Turn on Location Services, allow Location for Safari/Chrome and this website, then tap again. Directions still work using the establishment pin.
                  </p>
                )}
              </>
            )}
          </CardContent>
        </Card>
      </section>

      {mobileDiscoveryPanel && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center bg-[#193364]/35 p-4 backdrop-blur-sm lg:hidden"
          role="presentation"
          onClick={() => setMobileDiscoveryPanel(null)}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="mobile-discovery-title"
            className="max-h-[85dvh] w-full max-w-lg overflow-y-auto rounded-[1.75rem] bg-[#E0E5EC] p-4 text-[#193364] shadow-[0_12px_30px_rgba(25,51,100,0.22)]"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-4">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">VistaBalayan discovery</p>
                <h2 id="mobile-discovery-title" className="mt-1 text-2xl font-semibold tracking-[-0.025em]">
                  {mobileDiscoveryPanel === 'nearest' ? (userLocation ? 'Close to you' : 'Nearby stays') : 'Where to stay next'}
                </h2>
              </div>
              <Button
                type="button"
                variant="outline"
                aria-label="Close discovery panel"
                onClick={() => setMobileDiscoveryPanel(null)}
                className="h-10 w-10 shrink-0 rounded-full border-[#AFB3B5] bg-[#E5E8E1] p-0 text-[#193364] shadow-none hover:bg-[#F5F8FF]"
              >
                <X className="h-5 w-5" strokeWidth={1.8} />
              </Button>
            </div>

            {mobileDiscoveryPanel === 'recommendations' ? (
              <div className="space-y-3">
                <p className="text-sm leading-5 text-slate-600">AI-assisted recommendations of nearby tourist establishments based on your searches, location, or preferences. Open a pick to see the explanation.</p>
                {recommendations.length > 0 ? recommendations.map((est) => (
                  <button
                    key={est.id}
                    type="button"
                    onClick={() => { setMobileDiscoveryPanel(null); openDetails(est) }}
                    className="w-full rounded-2xl border border-[#AFB3B5] bg-[#E5E8E1] p-4 text-left transition hover:border-[#193364]/35 hover:bg-[#E5E8E1] active:translate-y-[1px]"
                  >
                    <div className="flex items-start gap-3">
                      <div className="public-neumorphic-inset mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl text-[#193364]">
                        {React.createElement(getCategoryIcon(est.type), { className: 'h-5 w-5', strokeWidth: 1.8 })}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold text-[#193364]">{est.name}</p>
                        <RecommendationExplanationPreview
                          explanation={recommendationExplanations[est.id]}
                          fallback={getSafeRecommendationReason(est.reason)}
                          loading={recommendationExplanationRequests.current.has(`${est.id}:${getDistanceCacheKey(est.distance)}`)}
                        />
                      </div>
                    </div>
                  </button>
                )) : (
                  <div className="rounded-2xl border border-dashed border-[#AFB3B5] bg-[#E5E8E1] p-4 text-sm text-slate-600" role="status">
                    <p className="font-semibold text-[#193364]">No establishment to recommend</p>
                    <p className="mt-1">{recommendationEmptyMessage}</p>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-sm leading-5 text-slate-600">
                  {userLocation ? 'Showing the closest destinations using routed road estimates when available.' : 'Allow location access to sort destinations by distance from you.'}
                </p>
                {nearestStays.map((est) => (
                  <button
                    key={est.id}
                    type="button"
                    onClick={() => { setMobileDiscoveryPanel(null); openDetails(est) }}
                    className="w-full rounded-2xl border border-[#AFB3B5]/70 bg-[#F5F8FF] p-4 text-left transition hover:bg-[#E5E8E1] active:translate-y-[1px]"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate font-semibold leading-5 text-slate-950">{est.name}</p>
                        <p className="mt-1 text-sm text-slate-500">{getPublicCategory(est.type, est.dot_classification)}</p>
                      </div>
                      <Badge variant="outline" className="shrink-0 rounded-full border-[#AFB3B5] bg-[#F5F8FF] px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-none">
                        {est.distance === null ? 'Use GPS' : `${est.distance.toFixed(1)} km route`}
                      </Badge>
                    </div>
                  </button>
                ))}
                {(locationStatus !== 'ready' || routeStatus === 'error') && (
                  <Button
                    type="button"
                    onClick={requestLocation}
                    disabled={locationStatus === 'loading'}
                    className="mt-2 w-full rounded-2xl bg-[#193364] py-3 text-sm font-semibold text-white shadow-[5px_5px_10px_rgba(163,177,198,0.60),-5px_-5px_10px_rgba(255,255,255,0.52)] hover:bg-[#193364] disabled:cursor-wait disabled:opacity-80"
                  >
                    {locationStatus === 'loading' && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />}
                    {locationStatus === 'loading' ? 'Getting phone location...' : routeStatus === 'error' ? 'Retry GPS distance' : 'Use my location'}
                  </Button>
                )}
                {locationStatus === 'blocked' && (
                  <p className="rounded-2xl bg-amber-50 p-3 text-xs leading-5 text-amber-800">
                    Location access is blocked. Allow location for this website, then try again.
                  </p>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {selectedEstablishment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#193364]/35 p-4 backdrop-blur-sm" onClick={() => setSelectedEstablishment(null)}>
          <div className="relative w-full max-w-3xl" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setSelectedEstablishment(null)}
              className="absolute right-4 top-4 z-30 flex h-10 w-10 items-center justify-center rounded-full bg-[#E0E5EC] text-slate-700 shadow-[5px_5px_10px_rgba(163,177,198,0.60),-5px_-5px_10px_rgba(255,255,255,0.52)] ring-1 ring-[#AFB3B5] transition hover:bg-[#F5F8FF] hover:text-slate-950"
              aria-label="Close establishment details"
            >
              <X className="h-5 w-5" strokeWidth={1.9} />
            </button>
            <div className="max-h-[90dvh] overflow-y-auto rounded-[2rem] bg-[#E0E5EC] shadow-[12px_12px_28px_rgba(163,177,198,0.62),-8px_-8px_20px_rgba(255,255,255,0.58)]">
              {selectedPhotos.length > 0 ? (
              <div className="bg-[#193364]">
                <div className="relative">
                  <img src={selectedPhoto} alt={`${selectedEstablishment.name} photo ${selectedPhotoIndex + 1}`} className="h-72 w-full object-cover sm:h-96" />
                  {selectedPhotos.length > 1 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setSelectedPhotoIndex((current) => (current === 0 ? selectedPhotos.length - 1 : current - 1))}
                        className="absolute left-3 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-[#E0E5EC] text-xl font-semibold text-slate-900 shadow-lg transition hover:bg-[#F5F8FF]"
                        aria-label="Previous photo"
                      >
                        ‹
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedPhotoIndex((current) => (current + 1) % selectedPhotos.length)}
                        className="absolute right-3 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-[#E0E5EC] text-xl font-semibold text-slate-900 shadow-lg transition hover:bg-[#F5F8FF]"
                        aria-label="Next photo"
                      >
                        ›
                      </button>
                      <span className="absolute bottom-3 right-3 rounded-full bg-[#193364]/75 px-3 py-1 text-xs font-semibold text-white shadow-lg">
                        {selectedPhotoIndex + 1} / {selectedPhotos.length}
                      </span>
                    </>
                  )}
                </div>
                {selectedPhotos.length > 1 && (
                  <div className="flex gap-2 overflow-x-auto p-3">
                    {selectedPhotos.map((photo, index) => (
                      <button
                        key={`${photo}-${index}`}
                        type="button"
                        onClick={() => setSelectedPhotoIndex(index)}
                        className={`h-16 w-20 shrink-0 overflow-hidden rounded-xl border-2 transition ${index === selectedPhotoIndex ? 'border-white' : 'border-transparent opacity-70 hover:opacity-100'}`}
                        aria-label={`View photo ${index + 1}`}
                      >
                        <img src={photo} alt={`${selectedEstablishment.name} thumbnail ${index + 1}`} className="h-full w-full object-cover" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="public-neumorphic-inset flex h-56 items-center justify-center">
                {React.createElement(getCategoryIcon(selectedEstablishment.type), { className: 'h-14 w-14 text-[#6C9772]', strokeWidth: 1.8 })}
              </div>
            )}
            <div className="p-6 sm:p-8">
              <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <Badge className="mb-3 rounded-full bg-[#E5E8E1] px-3 py-1 text-xs font-semibold text-[#193364] shadow-none hover:bg-[#E5E8E1]">
                    {getPublicCategory(selectedEstablishment.type)}
                  </Badge>
                  <h2 className="min-w-0 break-words [overflow-wrap:anywhere] text-3xl font-semibold tracking-[-0.035em] text-slate-950">{selectedEstablishment.name}</h2>
                </div>
                <div className="rounded-full bg-[#F5F8FF] px-3 py-2">
                  <RatingDisplay summary={selectedRating} />
                </div>
              </div>

              {selectedRecommendationContext && (
                <div className="mb-5 rounded-2xl border border-[#AFB3B5] bg-[#E5E8E1] p-4 shadow-[inset_3px_3px_7px_rgba(163,177,198,0.25),inset_-3px_-3px_7px_rgba(255,255,255,0.62)] sm:p-5">
                  <div className="flex min-w-0 flex-col gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="public-neumorphic-inset flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-[#193364]">
                        <Sparkles className="h-4 w-4" strokeWidth={1.8} />
                      </div>
                      <h3 className="min-w-0 text-base font-semibold leading-5 text-[#193364]">Why this place was recommended</h3>
                    </div>
                    <div className="min-w-0 flex-1">
                      {recommendationExplanationLoading ? (
                        <p className="text-justify text-sm leading-6 text-slate-600 [text-wrap:pretty] hyphens-auto" data-ai-text-spacing="justified-even-indent">Loading recommendation details…</p>
                      ) : recommendationExplanation ? (
                        <p className="text-justify text-sm leading-6 text-slate-700 [text-wrap:pretty] hyphens-auto" data-ai-text-spacing="justified-even-indent">{recommendationExplanation}</p>
                      ) : (
                        <p className="text-justify text-sm leading-6 text-slate-700 [text-wrap:pretty] hyphens-auto" data-ai-text-spacing="justified-even-indent">{getSafeRecommendationReason(selectedRecommendationContext.reason)}</p>
                      )}
                      {recommendationExplanationError && <p className="mt-2 text-xs leading-5 text-slate-500">{recommendationExplanationError} The recommendation signal is still shown above.</p>}
                    </div>
                  </div>
                </div>
              )}

              {selectedEstablishment.description && (
                <div className="mb-5 rounded-2xl bg-[#F5F8FF] p-5">
                  <h3 className="font-semibold text-slate-950">Establishment overview</h3>
                  <p className="mt-2 break-words text-justify leading-7 text-slate-600 [overflow-wrap:anywhere] hyphens-auto">{selectedEstablishment.description}</p>
                </div>
              )}

              <div className="grid gap-3 text-sm text-slate-700 sm:grid-cols-2">
                <InfoRow icon={MapPin} text={selectedEstablishment.address} singleLine />
                {selectedEstablishment.contact_number && <InfoRow icon={Phone} text={selectedEstablishment.contact_number} />}
                {selectedEstablishment.email && <InfoRow icon={Mail} text={selectedEstablishment.email} />}
                {selectedEstablishment.opening_hours && <InfoRow icon={Clock} text={selectedEstablishment.opening_hours} />}
                {selectedEstablishment.website_url && (
                  <a href={selectedEstablishment.website_url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 rounded-2xl bg-[#F5F8FF] p-3 font-medium text-[#193364] hover:bg-[#E5E8E1]">
                    <Globe className="h-4 w-4" strokeWidth={1.8} />
                    Visit website
                  </a>
                )}
              </div>

              <div className="public-neumorphic-surface mt-5 overflow-hidden rounded-2xl p-1">
                <div className="flex flex-col gap-3 rounded-xl p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <h3 className="font-semibold text-slate-950">Location & Directions</h3>
                    <p className="mt-1 text-sm text-slate-600">
                      {hasExactLocation(selectedEstablishment)
                        ? 'View the exact saved pin or get driving directions.'
                        : 'Exact map pin is not available yet for this listing.'}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      onClick={() => openDirectionsToEstablishment(selectedEstablishment)}
                      className="rounded-2xl bg-[#193364] px-4 py-2.5 text-sm font-semibold text-white shadow-none hover:bg-[#193364]"
                    >
                      <Navigation className="h-4 w-4" strokeWidth={1.8} />
                      Get Directions
                    </Button>
                    <Button
                      type="button"
                      onClick={() => setShowSelectedMap((current) => !current)}
                      variant="outline"
                      disabled={!hasExactLocation(selectedEstablishment)}
                      className="rounded-2xl border-[#AFB3B5] bg-[#F5F8FF] px-4 py-2.5 text-sm font-semibold text-[#193364] shadow-none hover:bg-[#E5E8E1] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <MapPin className="h-4 w-4" strokeWidth={1.8} />
                      {hasExactLocation(selectedEstablishment) ? (showSelectedMap ? 'Hide map' : 'View map') : 'No exact pin'}
                    </Button>
                  </div>
                </div>
                {showSelectedMap && (
                  <iframe
                    title={`${selectedEstablishment.name} OpenStreetMap location`}
                    src={getOpenStreetMapEmbedUrl(selectedEstablishment)}
                    className="h-64 w-full border-0"
                    loading="lazy"
                    referrerPolicy="no-referrer-when-downgrade"
                  />
                )}
              </div>

              <Separator className="my-6 bg-[#AFB3B5]" />

              <div className="public-neumorphic-inset rounded-2xl p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <h3 className="font-semibold leading-6 text-slate-950">Rate this establishment</h3>
                    <p className="mt-1 text-xs text-slate-500">Verified email accounts are required to submit or update ratings.</p>
                  </div>
                  <div className="grid shrink-0 grid-cols-5 gap-0.5" aria-label="Choose a rating from 1 to 5 stars">
                    {[1, 2, 3, 4, 5].map((rating) => (
                      <button
                        key={rating}
                        type="button"
                        onClick={() => setSelectedReviewRating(rating)}
                        disabled={submittingRating}
                        className="rounded-full p-1 text-[#193364] transition hover:scale-110 hover:bg-[#F5F8FF] disabled:cursor-not-allowed disabled:opacity-60 sm:p-1.5"
                        aria-label={`Rate ${rating} star${rating === 1 ? '' : 's'}`}
                      >
                        <Star
                          className={`h-5 w-5 sm:h-7 sm:w-7 ${rating <= (selectedReviewRating || selectedRating.visitorRating || 0) ? 'fill-[#193364]' : 'fill-white'}`}
                          strokeWidth={1.8}
                        />
                      </button>
                    ))}
                  </div>
                </div>
                <div className="mt-4 space-y-3">
                  {!verifiedPublicAccount && (
                    <div className="rounded-2xl border border-[#AFB3B5] bg-[#E5E8E1] p-3">
                      <p className="text-xs leading-5 text-slate-600">To provide a rating or review, please create an account or sign in using Google or email. Only verified accounts can submit feedback to help maintain the reliability and accountability of establishment ratings.</p>
                      <GoogleSignInButton onError={setAuthMessage} text="signin_with" className="mt-2" />
                      <div className="mt-2 grid gap-2 sm:grid-cols-2">
                        <input value={authEmail} onChange={(event) => setAuthEmail(event.target.value)} type="email" placeholder="Email address" className="rounded-xl border border-[#AFB3B5] bg-[#F5F8FF] p-2.5 text-sm" />
                        <input value={authPassword} onChange={(event) => setAuthPassword(event.target.value)} type="password" placeholder="Password (6+ characters)" className="rounded-xl border border-[#AFB3B5] bg-[#F5F8FF] p-2.5 text-sm" />
                      </div>
                      <div className="mt-2 flex flex-wrap gap-2"><Button type="button" onClick={() => void signInForRating()} variant="outline" className="rounded-xl text-xs">Sign in</Button><Button type="button" onClick={() => void signUpForRating()} disabled={authBusy || pendingVerificationEmail === authEmail.trim().toLowerCase()} variant="outline" className="rounded-xl text-xs">{authBusy ? 'Creating…' : 'Create account'}</Button><Button type="button" onClick={() => void sendPasswordRecovery()} variant="ghost" className="rounded-xl text-xs">Forgot password?</Button></div>
                      {pendingVerificationEmail && <div className="mt-3 rounded-xl border border-[#AFB3B5] bg-[#F5F8FF] p-3"><p className="text-xs text-slate-600">Enter the 6-digit code sent to <strong>{pendingVerificationEmail}</strong>.</p><div className="mt-2 flex flex-wrap gap-2"><input value={authOtp} onChange={(event) => setAuthOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="OTP code" aria-label="Email verification code" className="min-w-0 flex-1 rounded-xl border border-[#AFB3B5] bg-white p-2.5 text-sm tracking-[0.3em]" /><Button type="button" onClick={() => void verifyRatingEmail()} className="rounded-xl bg-[#193364] text-xs text-white">Verify email</Button><Button type="button" onClick={() => void resendRatingEmailCode()} variant="ghost" className="rounded-xl text-xs">Resend code</Button></div></div>}
                      {authMessage && <p className="mt-2 text-xs text-slate-600">{authMessage}</p>}
                    </div>
                  )}
                  <textarea
                    value={reviewComment}
                    onChange={(e) => setReviewComment(e.target.value.slice(0, 500))}
                    placeholder="Optional: tell others why you chose this rating"
                    className="min-h-24 w-full rounded-2xl border border-[#AFB3B5] bg-[#F5F8FF] p-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:ring-4 focus:ring-[#6C9772]/25"
                  />
                  <div className="rounded-2xl border border-dashed border-[#AFB3B5] bg-[#E5E8E1] p-3">
                    <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-semibold text-[#193364]">
                      <ImagePlus className="h-4 w-4" />
                      Add a photo (optional)
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="sr-only"
                        disabled={submittingRating}
                        onChange={(event) => {
                          const file = event.target.files?.[0]
                          event.target.value = ''
                          if (!file) return
                          if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
                            setRatingMessage('Please choose a JPG, PNG, or WebP image.')
                            return
                          }
                          if (file.size > 5 * 1024 * 1024) {
                            setRatingMessage('Review photos must be 5 MB or smaller.')
                            return
                          }
                          setReviewPhoto(file)
                          setReviewPhotoPreview(URL.createObjectURL(file))
                          setRatingMessage('')
                        }}
                      />
                    </label>
                    {reviewPhoto && (
                      <div className="mt-3 flex items-center gap-3">
                        {reviewPhotoPreview && <img src={reviewPhotoPreview} alt="Selected review preview" className="h-16 w-16 rounded-xl object-cover" />}
                        <div className="min-w-0 flex-1 text-xs text-slate-600">
                          <p className="truncate">{reviewPhoto.name}</p>
                          <button type="button" onClick={() => { setReviewPhoto(null); setReviewPhotoPreview('') }} className="mt-1 font-semibold text-rose-700 hover:underline">Remove photo</button>
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <p className="text-xs text-slate-500">Your account profile name will be shown · {reviewComment.length}/500 comment characters</p>
                    <Button
                      type="button"
                      onClick={submitRating}
                      disabled={submittingRating || selectedReviewRating < 1 || !verifiedPublicAccount}
                      className="rounded-2xl bg-[#193364] px-5 py-2.5 text-sm font-semibold text-white shadow-none transition hover:bg-[#193364] disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {submittingRating ? 'Saving...' : 'Submit rating'}
                    </Button>
                  </div>
                </div>
                {ratingMessage && <p className="mt-3 text-sm font-medium text-[#193364]">{ratingMessage}</p>}
              </div>

              <ReviewSummary summary={selectedRating} reviews={selectedReviews} onReport={reportReview} />


              <Button
                onClick={() => setSelectedEstablishment(null)}
                className="mt-6 w-full rounded-2xl bg-[#193364] py-3.5 font-semibold text-white shadow-none transition hover:bg-[#193364] active:translate-y-[1px]"
              >
                Close
              </Button>
            </div>
            </div>
          </div>
        </div>
      )}
      {reportingReview && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-[#193364]/35 p-4 backdrop-blur-sm" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !submittingReport) setReportingReview(null) }}>
          <section className="w-full max-w-lg rounded-[2rem] border border-white/80 bg-[#E0E5EC] p-6 shadow-[14px_14px_30px_rgba(25,51,100,.28),-10px_-10px_24px_rgba(255,255,255,.78)] sm:p-7" role="dialog" aria-modal="true" aria-labelledby="report-review-title">
            <div className="flex items-start justify-between gap-4"><div><p className="text-xs font-bold uppercase tracking-[0.14em] text-[#6474A5]">Community safety</p><h2 id="report-review-title" className="mt-1 text-xl font-bold text-[#193364]">Report this review</h2><p className="mt-2 text-sm leading-6 text-slate-600">Choose the reason that best describes the violation.</p></div><button type="button" onClick={() => { if (!submittingReport) setReportingReview(null) }} disabled={submittingReport} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#E0E5EC] text-[#6474A5] shadow-[4px_4px_8px_rgba(163,177,198,.42),-4px_-4px_8px_rgba(255,255,255,.7)] disabled:opacity-50" aria-label="Close report dialog"><X className="h-5 w-5" /></button></div>
            <div className="mt-5 space-y-2">{reviewReportOptions.map((option) => <label key={option.value} className={`flex cursor-pointer items-center gap-3 rounded-2xl border px-4 py-3 text-sm font-medium transition ${reportReason === option.value ? 'border-[#6C63FF]/40 bg-[#E8E7FF] text-[#193364] shadow-[inset_3px_3px_7px_rgba(108,99,255,.12),inset_-3px_-3px_7px_rgba(255,255,255,.7)]' : 'border-white/70 bg-[#E0E5EC] text-slate-600 shadow-[4px_4px_8px_rgba(163,177,198,.3),-4px_-4px_8px_rgba(255,255,255,.65)]'}`}><input type="radio" name="review-report-reason" value={option.value} checked={reportReason === option.value} onChange={() => setReportReason(option.value)} className="h-4 w-4 accent-[#6C63FF]" />{option.label}</label>)}</div>
            <label className="mt-5 block text-sm font-semibold text-[#193364]">Additional details <span className="font-normal text-slate-500">(optional, except Other)</span><textarea value={reportDetails} onChange={(event) => setReportDetails(event.target.value)} maxLength={400} rows={3} disabled={submittingReport} placeholder="Tell the Tourism Officer more about the issue" className="mt-2 w-full resize-y rounded-2xl border border-white/70 bg-[#E0E5EC] p-4 text-sm leading-6 text-slate-700 outline-none shadow-[inset_4px_4px_9px_rgba(163,177,198,.42),inset_-4px_-4px_9px_rgba(255,255,255,.72)] placeholder:text-slate-400 focus:border-[#6C63FF]/50 focus:ring-2 focus:ring-[#6C63FF]/20" /></label>
            <div className="mt-5 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end"><button type="button" onClick={() => setReportingReview(null)} disabled={submittingReport} className="min-h-11 rounded-2xl bg-[#E0E5EC] px-5 py-2.5 text-sm font-semibold text-[#193364] shadow-[5px_5px_10px_rgba(163,177,198,.48),-5px_-5px_10px_rgba(255,255,255,.72)] disabled:opacity-50">Cancel</button><button type="button" onClick={() => void submitReviewReport()} disabled={submittingReport || !reportReason || (reportReason === 'other' && reportDetails.trim().length < 3)} className="min-h-11 rounded-2xl bg-[#193364] px-5 py-2.5 text-sm font-semibold text-white shadow-[5px_5px_10px_rgba(163,177,198,.48),-5px_-5px_10px_rgba(255,255,255,.72)] hover:bg-[#27477D] disabled:cursor-not-allowed disabled:opacity-50">{submittingReport ? 'Submitting...' : 'Submit report'}</button></div>
          </section>
        </div>
      )}
      <footer className="border-t border-[#AFB3B5] bg-[#E0E5EC] px-5 py-8 text-sm text-slate-600 sm:px-10 sm:py-10">
        <div className="mx-auto grid max-w-7xl gap-6 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
          <div className="max-w-md">
            <p className="font-semibold text-[#193364]">VistaBalayan Tourism</p>
            <p className="mt-2 leading-6">Tourism discovery and establishment information for Balayan.</p>
          </div>
          <nav aria-label="Footer links" className="flex flex-wrap gap-x-5 gap-y-3 sm:justify-end">
            <a href="/account" className="inline-flex items-center gap-1.5 underline underline-offset-2 hover:text-[#193364]"><UserRound className="h-3.5 w-3.5" /> Account</a>
            <a href="/privacy-policy" className="underline underline-offset-2 hover:text-[#193364]">Privacy Policy</a>
            <a href="/terms-and-conditions" className="underline underline-offset-2 hover:text-[#193364]">Terms and Conditions</a>
            <a href="/cookie-policy" className="underline underline-offset-2 hover:text-[#193364]">Cookie Policy</a>
          </nav>
        </div>
      </footer>
    </main>
  )
}

function RecommendationExplanationPreview({ explanation, fallback, loading }: { explanation?: string; fallback: string; loading: boolean }) {
  const text = loading ? 'Loading recommendation details…' : explanation || fallback

  return (
    <div className="mt-2 text-left">
      <div className="line-clamp-2 pr-1 text-sm leading-5 text-[#323232]">
        <p>{text}</p>
      </div>
      <span className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-[#193364]">
        Show more <ChevronRight className="h-3.5 w-3.5" strokeWidth={2} />
      </span>
    </div>
  )
}

function ReviewSummary({ summary, reviews, onReport }: { summary: RatingSummary; reviews: RatingReview[]; onReport: (review: RatingReview) => void }) {
  const [selectedRating, setSelectedRating] = useState(0)
  const [expandedPhoto, setExpandedPhoto] = useState<string | null>(null)
  const sortedReviews = sortReviewsForDisplay(reviews)
  const filteredReviews = selectedRating > 0
    ? sortedReviews.filter((review) => review.rating === selectedRating)
    : sortedReviews

  return (
    <div className="public-neumorphic-surface mt-6 rounded-2xl p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-lg font-semibold leading-6 text-slate-950 sm:text-base">Reviews & ratings</h3>
          <p className="mt-1 text-sm leading-5 text-slate-600">{summary.count === 0 ? 'No ratings yet.' : `${summary.count} published rating${summary.count === 1 ? '' : 's'} · ${summary.commentCount} with comment${summary.commentCount === 1 ? '' : 's'}`}</p>
          {summary.count > 0 && summary.positivePercentage != null && <p className="mt-1 text-xs text-slate-500">{summary.positivePercentage.toFixed(1)}% positive ratings{summary.satisfactionScore != null ? ` · Satisfaction score ${summary.satisfactionScore.toFixed(1)}/100` : ''}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {selectedRating > 0 && (
            <button
              type="button"
              onClick={() => setSelectedRating(0)}
              className="whitespace-nowrap rounded-full bg-[#E5E8E1] px-3 py-1.5 text-xs font-semibold text-[#193364] transition hover:bg-[#AFB3B5]"
            >
              Clear filter
            </button>
          )}
          <MessageSquare className="h-5 w-5 shrink-0 text-[#193364]" strokeWidth={1.8} />
        </div>
      </div>

      <div className="mt-4 grid grid-cols-5 gap-1.5" aria-label="Filter reviews by star rating">
        {[5, 4, 3, 2, 1].map((star) => {
          const count = summary.breakdown[star as keyof RatingBreakdown] || 0
          const hasReviews = count > 0
          return (
            <button
              key={star}
              type="button"
              onClick={() => setSelectedRating((current) => current === star ? 0 : star)}
              className={`min-w-0 rounded-2xl border px-1.5 py-2 text-center text-xs font-semibold transition active:translate-y-[1px] ${
                selectedRating === star
                  ? 'border-[#193364] bg-[#E5E8E1] text-[#193364] shadow-sm'
                  : 'border-slate-100 bg-[#F5F8FF] text-slate-600 hover:border-[#AFB3B5] hover:bg-[#E5E8E1]'
              }`}
              aria-pressed={selectedRating === star}
              aria-label={`Show ${star} star review${star === 1 ? '' : 's'}`}
            >
              <span className="flex items-center justify-center gap-0.5 whitespace-nowrap">
                {star}
                <Star className={`h-3.5 w-3.5 ${hasReviews ? 'fill-[#193364] text-[#193364]' : 'fill-slate-100 text-slate-300'}`} strokeWidth={1.8} />
              </span>
              <span className={`mt-1 block text-[11px] leading-none ${hasReviews ? 'text-slate-800' : 'text-slate-400'}`}>{count}</span>
            </button>
          )
        })}
      </div>

      <p className="mt-3 text-xs text-slate-500">
        {selectedRating > 0 ? `Showing ${selectedRating}-star reviews only.` : 'Tap a star filter to filter reviews.'}
      </p>

      <div className="mt-5 space-y-3">
        {filteredReviews.length === 0 ? (
          <p className="rounded-2xl bg-[#F5F8FF] p-4 text-sm text-slate-500">{selectedRating > 0 ? `No ${selectedRating}-star reviews yet.` : 'No public review comments yet.'}</p>
        ) : (
          filteredReviews.map((review, index) => {
            const display = getReviewDisplay(review)
            return (
              <div key={`${review.establishment_id}-${review.created_at}-${index}`} className="rounded-2xl bg-[#F5F8FF] p-4">
                <div className="flex items-start gap-3">
                  {review.reviewer_avatar_url ? (
                    <img src={review.reviewer_avatar_url} alt={`${display.reviewerName} profile`} className="h-10 w-10 shrink-0 rounded-full object-cover" loading="lazy" />
                  ) : (
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#193364] text-sm font-bold text-white" aria-hidden="true">{display.reviewerName.charAt(0).toUpperCase()}</div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-3">
                      <p className="truncate text-sm font-semibold text-slate-800">{display.reviewerName}</p>
                      <span className="shrink-0 text-xs text-slate-400">{new Date(review.created_at).toLocaleDateString()}</span>
                    </div>
                    <RatingDisplay summary={{ average: review.rating, count: 1, breakdown: { ...emptyBreakdown, [review.rating]: 1 }, commentCount: display.comment ? 1 : 0 }} className="mt-1" />
                  </div>
                </div>
                {review.photo_path && (
                  <button
                    type="button"
                    onClick={() => setExpandedPhoto(supabase.storage.from('review-photos').getPublicUrl(review.photo_path as string).data.publicUrl)}
                    className="group mt-3 block overflow-hidden rounded-xl text-left focus:outline-none focus:ring-4 focus:ring-[#6C9772]/30"
                    aria-label="Expand photo shared with this review"
                  >
                    <img
                      src={supabase.storage.from('review-photos').getPublicUrl(review.photo_path).data.publicUrl}
                      alt="Photo shared with this review. Click to expand."
                      className="h-20 w-28 rounded-xl object-cover transition duration-200 group-hover:scale-105"
                      loading="lazy"
                    />
                    <span className="mt-1 block text-[11px] font-medium text-[#193364]">Click to expand</span>
                  </button>
                )}
                {display.comment && <p className="mt-2 text-sm leading-6 text-slate-600">{display.comment}</p>}
                {review.id && <button type="button" onClick={() => onReport(review)} className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 transition hover:text-red-700"><Flag className="h-3.5 w-3.5" />Report this review</button>}
              </div>
            )
          })
        )}
      </div>

      {expandedPhoto && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-[#193364]/90 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Expanded review photo"
          onClick={() => setExpandedPhoto(null)}
        >
          <button
            type="button"
            onClick={() => setExpandedPhoto(null)}
            className="absolute right-4 top-4 flex h-11 w-11 items-center justify-center rounded-full bg-[#E0E5EC] text-slate-900 shadow-lg hover:bg-[#F5F8FF] focus:outline-none focus:ring-4 focus:ring-white/50"
            aria-label="Close expanded photo"
          >
            <span className="text-2xl leading-none">×</span>
          </button>
          <img
            src={expandedPhoto}
            alt="Expanded photo shared with this review"
            className="max-h-[88vh] max-w-[94vw] rounded-2xl object-contain shadow-[12px_12px_28px_rgba(15,25,45,0.34),-8px_-8px_20px_rgba(255,255,255,0.14)]"
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      )}
    </div>
  )
}

function RatingDisplay({ summary, className = '' }: { summary?: RatingSummary; className?: string }) {
  const rating = summary || emptyRatingSummary
  if (rating.count === 0) return <span className={`text-sm font-medium text-slate-500 ${className}`}>No ratings yet</span>
  const rounded = Math.round(rating.average)

  return (
    <div className={`flex items-center gap-2 text-sm font-semibold text-slate-600 ${className}`}>
      <div className="flex items-center gap-0.5 text-[#193364]">
        {[1, 2, 3, 4, 5].map((star) => (
          <Star key={star} className={`h-4 w-4 ${star <= rounded ? 'fill-[#193364]' : 'fill-slate-100'}`} strokeWidth={1.8} />
        ))}
      </div>
      <span>{rating.average.toFixed(1)} ({rating.count})</span>
    </div>
  )
}

function InfoRow({ icon: Icon, text, singleLine = false }: { icon: React.ElementType; text: string; singleLine?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-2xl bg-[#F5F8FF] p-3">
      <Icon className="h-4 w-4 shrink-0 text-slate-500" strokeWidth={1.8} />
      <span className={singleLine ? 'min-w-0 flex-1 truncate whitespace-nowrap' : 'min-w-0 flex-1 break-words [overflow-wrap:anywhere]'} title={singleLine ? text : undefined}>{text}</span>
    </div>
  )
}
