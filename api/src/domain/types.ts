export type PlayerStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'DEACTIVATED';
export type BookingStatus = 'CONFIRMED' | 'WAITLISTED' | 'WITHDRAWN' | 'REMOVED';
export type SlotStatus = 'OPEN' | 'ALLOCATED' | 'UNDER_STRENGTH' | 'CANCELLED' | 'COMPLETED';

export interface PlayerDoc {
  id: string;
  email: string;
  name: string;
  phone?: string;
  rank: number | null;
  categoryId: string | null;
  status: PlayerStatus;
  isAdmin: boolean;
  createdAt: string;
  approvedAt?: string;
  approvedBy?: string;
}

export interface EmailIndexDoc {
  id: string;
  email: string;
  playerId: string;
  /**
   * When this row was claimed for `playerId`. Optional because rows written
   * before the takeover grace period existed do not carry it; see
   * playerService.claimIsStale for how those are treated.
   */
  claimedAt?: string;
  _etag?: string;
}

export interface CategoryDoc {
  id: string;
  name: string;
  sortOrder: number;
}

export interface VenueDoc {
  id: string;
  name: string;
  address?: string;
  defaultCourtCount: number;
}

export interface BookingEntry {
  playerId: string;
  bookedAt: string;
  status: BookingStatus;
  court: number | null;
  pinned: boolean;
  withdrawnAt: string | null;
  removedBy: string | null;
  /**
   * An admin put this player on the waiting list, so automatic promotion
   * passes them over until an admin confirms them again. Optional because
   * entries written before it existed carry no such field, and absent means
   * not held.
   */
  held?: boolean;
}

export interface SlotDoc {
  id: string;
  venueId: string;
  venueName: string;
  startsAt: string;
  endsAt: string;
  courtCount: number;
  maxPerCourt: number;
  minPerCourt: number;
  status: SlotStatus;
  allocatedAt: string | null;
  courtsReleased: number;
  bookings: BookingEntry[];
  /**
   * An admin marked this session free: everyone who played it is charged £0
   * for it, and their hours still count. Optional because slots written before
   * billing carry no such field, and absent means charged.
   */
  free?: boolean;
  _etag?: string;
}

/** A player as the allocator sees them: rank plus the tie-breakers. */
export interface AllocPlayer {
  playerId: string;
  rank: number;
  bookedAt: string;
  pinnedCourt?: number;
}

export interface AllocConfig {
  courtCount: number;
  maxPerCourt: number;
  minPerCourt: number;
  /** Set only by the admin's "play anyway" decision on an UNDER_STRENGTH slot. */
  ignoreMinimum?: boolean;
}

export interface AllocCourt {
  court: number;
  playerIds: string[];
}

export interface AllocResult {
  courts: AllocCourt[];
  released: number;
  underStrength: boolean;
  totalSpread: number;
}

/** One club-wide hourly rate for a stretch of London calendar dates. */
export interface RatePeriod {
  id: string;
  /** YYYY-MM-DD, inclusive. */
  from: string;
  /** YYYY-MM-DD, inclusive; null means until further notice. */
  to: string | null;
  pencePerHour: number;
  note: string;
}

/** The single `settings` document holding every rate period (id `rates`). */
export interface RatesDoc {
  id: 'rates';
  periods: RatePeriod[];
  updatedBy: string | null;
  updatedAt: string | null;
  _etag?: string;
}

export type PaymentMethod = 'CASH' | 'BANK_TRANSFER' | 'CARD' | 'OTHER';

/** A charge, a credit (a negative ITEM) or a payment on one player's account. */
export interface AccountLine {
  id: string;
  playerId: string;
  kind: 'ITEM' | 'PAYMENT';
  /** YYYY-MM-DD: when the charge applies, or when the money was received. */
  date: string;
  amountPence: number;
  label: string | null;
  method: PaymentMethod | null;
  note: string;
  batchId: string | null;
  createdBy: string;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string | null;
  _etag?: string;
}
