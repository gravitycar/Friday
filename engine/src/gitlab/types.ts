export interface GitLabUser {
  id: number;
  username: string;
  name?: string;
}

export interface Pipeline {
  id: number;
  status: string;
  sha: string;
  ref: string;
  web_url: string;
  created_at: string;
}

export interface MR {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string | null;
  state: string;
  draft: boolean;
  source_branch: string;
  target_branch: string;
  sha: string;
  web_url: string;
  author: GitLabUser;
  reviewers: GitLabUser[];
  labels: string[];
  has_conflicts: boolean;
  detailed_merge_status: string;
  merge_status?: string;
  updated_at: string;
}

export interface MRDetail extends MR {
  diff_refs: { base_sha: string; head_sha: string; start_sha: string } | null;
  head_pipeline: Pipeline | null;
  rebase_in_progress?: boolean;
  merge_error: string | null;
}

export interface Job {
  id: number;
  name: string;
  stage: string;
  status: string;
  allow_failure: boolean;
  failure_reason?: string;
  web_url: string;
  created_at: string;
  retried?: boolean;
}

export interface Note {
  id: number;
  type: string | null;
  body: string;
  author: GitLabUser;
  created_at: string;
  updated_at: string;
  system: boolean;
  resolvable: boolean;
  resolved?: boolean;
  resolved_by?: GitLabUser | null;
  position?: { new_path?: string; new_line?: number | null; old_path?: string; old_line?: number | null } | null;
}

export interface Discussion {
  id: string;
  individual_note: boolean;
  notes: Note[];
}

export interface AwardEmoji {
  id: number;
  name: string;
  user: GitLabUser;
}

export interface TokenInfo {
  id: number;
  name: string;
  scopes: string[];
  active: boolean;
  expires_at: string | null;
}
