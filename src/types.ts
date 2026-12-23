export type SubjectKind = "company" | "person";
export type Observation = "open" | "closed" | "update";
export type SignalStatus = "open" | "superseded" | "closed" | "merged" | "retired";
export type RecheckVerdict = "still_open" | "closed" | "repost" | "unknown";

export type SignalInput = {
  workspaceId: string;
  sourceUrl: string;
  sourceName: string;
  eventDate: string;
  dateChecked: string;
  subjectKind: SubjectKind;
  subjectName: string;
  kind: string;
  title: string;
  body: string;
  observation?: Observation;
};

export type SignalRow = {
  id: string;
  workspace_id: string;
  source_url: string;
  source_name: string;
  event_date: string;
  date_checked: string;
  subject_kind: SubjectKind;
  subject_name: string;
  subject_key: string;
  kind: string;
  title: string;
  body: string;
  observation: Observation;
  status: SignalStatus;
  superseded_by: string | null;
  closed_by: string | null;
  merged_into: string | null;
  cluster_id: string;
  created_at: string;
};

export type EvidenceItem = {
  signalId: string;
  sourceUrl: string;
  sourceName: string;
  eventDate: string;
  dateChecked: string;
  status: SignalStatus;
  title: string;
  role: "canonical" | "duplicate" | "repost" | "closing" | "superseded" | "update" | "stale_check";
};

export type RecheckResult = {
  verdict: RecheckVerdict;
  reason: string;
  signalId: string;
  clusterId: string;
  evidence: EvidenceItem[];
};

export type AddResult = {
  signal: SignalRow;
  action: "inserted" | "merged" | "superseded" | "closed" | "reposted";
  relatedSignalId: string | null;
  match?: {
    ftsRank: number;
    similarity: number;
    usedFullText: boolean;
    usedVector: boolean;
  };
};
