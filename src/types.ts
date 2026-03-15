export type MatchupStatus = "PENDING" | "IN_PROGRESS" | "COMPLETE" | "SUPERSEDED";
export type BatchStatus = "PENDING" | "RUNNING" | "COMPLETE" | "FAILED";
export type Variant = "standard" | "chess324" | "chess960" | "dfrc";

export interface Engine {
  id: number;
  name: string;
  uci_options: Record<string, string> | null;
  created_at: string;
}

export interface EngineVersion {
  id: number;
  engine_id: number;
  label: string;
  binary_path: string;
  created_at: string;
}

export interface AdjudicationSettings {
  draw?: { move_number: number; move_count: number; score: number };
  resign?: { move_count: number; score: number };
  syzygy_path?: string;
}

export interface RatingList {
  id: number;
  name: string;
  variant: Variant;
  time_control: string;
  opening_book: string;
  common_uci: Record<string, string> | null;
  adjudication: AdjudicationSettings | null;
  games_per_matchup: number;
  batch_size: number;
  deleted_at: string | null;
  created_at: string;
}

export interface Enrollment {
  id: number;
  list_id: number;
  engine_id: number;
  version_id: number;
  created_at: string;
}

export interface Matchup {
  id: number;
  list_id: number;
  engine_a_version_id: number;
  engine_b_version_id: number;
  status: MatchupStatus;
  pgn_path: string | null;
  created_at: string;
}

export interface Batch {
  id: number;
  matchup_id: number;
  batch_number: number;
  status: BatchStatus;
  pgn_path: string | null;
  created_at: string;
}

export interface Snapshot {
  id: number;
  list_id: number;
  timestamp: string;
  directory: string;
}
